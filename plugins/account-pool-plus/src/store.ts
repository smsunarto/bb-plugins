import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { PluginKvStorage } from "@get-bb/plugin-sdk";
import {
  accountSchema,
  accountSecretSchema,
  EMPTY_FAMILY_WEEKLY,
  hubTokenSummarySchema,
  providerSchema,
  quotaSchema,
  type Account,
  type AccountQuota,
  type AccountSecret,
  type HubTokenSummary,
  type PoolProvider,
} from "./contracts.js";
import { isPluginPrincipal, pluginIdOf } from "./plugin-principal.js";

const ACCOUNTS_KEY = "accounts:v1";
const ACCOUNT_LAST_USED_PERSIST_MS = 60 * 1_000;
const accountsSchema = z.array(accountSchema);
/** Account fields only the retired Antigravity provider wrote (removed in BBP-271). */
const RETIRED_ACCOUNT_FIELDS = new Set([
  "antigravityHostId",
  "antigravityProfileId",
  "antigravityGeminiDir",
  "antigravityAppDataDir",
]);

/** Whether a stored account belongs to, or carries fields of, the retired Antigravity provider. */
function isRetired(account: unknown): boolean {
  if (typeof account !== "object" || account === null) return false;
  return (
    (account as { provider?: unknown }).provider === "antigravity" ||
    Object.keys(account).some((field) => RETIRED_ACCOUNT_FIELDS.has(field))
  );
}

/**
 * The stored accounts without retired Antigravity accounts and fields, and the ids
 * it dropped, or null when nothing stored is retired. The strict account schema
 * would otherwise reject the whole list.
 */
function withoutRetiredAccounts(value: unknown): { accounts: unknown[]; dropped: string[] } | null {
  if (!Array.isArray(value) || !value.some(isRetired)) return null;
  const accounts: unknown[] = [];
  const dropped: string[] = [];
  for (const account of value) {
    if (!isRetired(account)) {
      accounts.push(account);
      continue;
    }
    const stored = account as Record<string, unknown>;
    if (stored.provider === "antigravity") {
      if (typeof stored.id === "string") dropped.push(stored.id);
      continue;
    }
    accounts.push(
      Object.fromEntries(
        Object.entries(stored).filter(([field]) => !RETIRED_ACCOUNT_FIELDS.has(field)),
      ),
    );
  }
  return { accounts, dropped };
}
const HUB_TOKEN_PREFIX = "hub-token-";
const HUB_TOKEN_GRACE_MS = 10 * 60 * 1_000;
const HUB_TOKEN_LAST_USED_PERSIST_MS = 60 * 1_000;
const REJECTED_REFRESH_PREFIX = "rejected-refresh:";
const rejectedRefreshSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
    message: z.string(),
  })
  .strict();

interface RefreshRejection {
  message: string;
  sameToken: boolean;
}

function refreshTokenFingerprint(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("hex");
}

const tokenValueSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const priorHubTokenSchema = z
  .object({
    value: tokenValueSchema,
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();
const storedHubTokenSchema = z
  .object({
    hostId: z.string().min(1),
    value: tokenValueSchema,
    mintedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    previous: z.array(priorHubTokenSchema),
    /** For a plugin token, the installedAt of the plugin installation it was issued to. */
    installedAt: z.number().nullable().optional(),
  })
  .strict();
type StoredHubToken = z.infer<typeof storedHubTokenSchema>;

const routedThreadSchema = z
  .object({
    hostId: z.string().min(1),
    routedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RoutedThread = z.infer<typeof routedThreadSchema> & {
  threadId: string;
};

export async function moveAccountSecretFiles(from: string, to: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(from);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
  await fs.mkdir(to, { recursive: true, mode: 0o700 });
  await fs.chmod(to, 0o700);
  for (const name of names) {
    await fs.rename(path.join(from, name), path.join(to, name));
  }
  await fs.rmdir(from);
}

export class AccountStore {
  private mutationLock: Promise<void> | null = null;

  constructor(
    private readonly kv: PluginKvStorage,
    private readonly secretsDir: string,
  ) {}

  /** Retired-account cleanup for this start; cleared when it fails, so a retry runs it again. */
  private retiredDropped: Promise<void> | null = null;

  async initialize(): Promise<void> {
    await this.ensureSecretsDir();
    this.retiredDropped ??= this.dropRetiredAccounts().catch((error: unknown) => {
      this.retiredDropped = null;
      throw error;
    });
    await this.retiredDropped;
  }

  private async ensureSecretsDir(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
  }

  /**
   * Once per start, drop Antigravity accounts, which BBP-271 retired: delete their secret
   * files, then store the list without them, so an interrupted run is safe to repeat. The
   * files hold only the profile's host paths; the OAuth tokens stay in the profile
   * directory on its host (see README).
   */
  private async dropRetiredAccounts(): Promise<void> {
    const cleaned = withoutRetiredAccounts(await this.kv.get(ACCOUNTS_KEY));
    if (cleaned === null) return;
    for (const id of cleaned.dropped) {
      if (z.string().uuid().safeParse(id).success) {
        await fs.rm(this.accountSecretPath(id), { force: true });
      }
    }
    await this.kv.set(ACCOUNTS_KEY, cleaned.accounts);
  }

  async list(): Promise<Account[]> {
    const value = await this.kv.get(ACCOUNTS_KEY);
    if (value === undefined) return [];
    return accountsSchema.parse(value);
  }

  async get(id: string): Promise<Account | null> {
    return (await this.list()).find((account) => account.id === id) ?? null;
  }

  async add(
    input: Omit<Account, "id" | "createdAt" | "lastUsedAt" | "lastUsedHostId">,
    secret: AccountSecret,
  ): Promise<Account> {
    return this.serialized(async () => {
      const account = accountSchema.parse({
        ...input,
        id: randomUUID(),
        createdAt: Date.now(),
        lastUsedAt: null,
        lastUsedHostId: null,
      });
      await this.writeSecret(account.id, secret);
      try {
        const accounts = await this.list();
        accounts.push(account);
        await this.kv.set(ACCOUNTS_KEY, accounts);
      } catch (error) {
        await fs.rm(this.accountSecretPath(account.id), { force: true });
        throw error;
      }
      return account;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const next = accounts.filter((account) => account.id !== id);
      if (next.length === accounts.length) return false;
      await this.kv.set(ACCOUNTS_KEY, next);
      await fs.rm(this.accountSecretPath(id), { force: true });
      await this.kv.delete(this.rejectedRefreshKey(id));
      return true;
    });
  }

  async setEnabled(id: string, enabled: boolean): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, enabled }));
  }

  async setPriority(id: string, priority: number): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, priority }));
  }

  async setSubscriptionType(id: string, subscriptionType: string): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, subscriptionType }));
  }

  async reorder(provider: PoolProvider, accountIds: string[]): Promise<void> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const current = accounts.filter((account) => account.provider === provider);
      const positions = new Map(accountIds.map((id, index) => [id, index]));
      if (
        positions.size !== accountIds.length ||
        current.length !== positions.size ||
        current.some((account) => !positions.has(account.id))
      ) {
        throw new Error(
          "Include every account for this provider exactly once. Refresh the account list and try again.",
        );
      }
      const reordered: Account[] = [];
      for (const account of accounts) {
        const position = positions.get(account.id);
        reordered.push(position === undefined ? account : { ...account, priority: position + 1 });
      }
      await this.kv.set(ACCOUNTS_KEY, reordered);
    });
  }

  async recordUsed(id: string, lastUsedAt: number, lastUsedHostId: string): Promise<boolean> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return false;
      if (
        current.lastUsedAt !== null &&
        current.lastUsedHostId === lastUsedHostId &&
        lastUsedAt - current.lastUsedAt < ACCOUNT_LAST_USED_PERSIST_MS
      ) {
        return false;
      }
      accounts[index] = accountSchema.parse({
        ...current,
        lastUsedAt,
        lastUsedHostId,
      });
      await this.kv.set(ACCOUNTS_KEY, accounts);
      return true;
    });
  }

  async applyLogin(
    id: string,
    identity: Pick<Account, "email" | "accountUuid" | "subscriptionType" | "rateLimitTier">,
  ): Promise<Account | null> {
    return this.update(id, (account) => ({
      ...account,
      email: identity.email ?? account.email,
      accountUuid: identity.accountUuid ?? account.accountUuid,
      subscriptionType: identity.subscriptionType ?? account.subscriptionType,
      rateLimitTier: identity.rateLimitTier ?? account.rateLimitTier,
    }));
  }

  async setAccountUuid(id: string, accountUuid: string): Promise<Account | null> {
    return this.update(id, (account) => ({ ...account, accountUuid }));
  }

  private async update(id: string, change: (account: Account) => Account): Promise<Account | null> {
    return this.serialized(async () => {
      const accounts = await this.list();
      const index = accounts.findIndex((account) => account.id === id);
      const current = accounts[index];
      if (index < 0 || current === undefined) return null;
      const updated = accountSchema.parse(change(current));
      accounts[index] = updated;
      await this.kv.set(ACCOUNTS_KEY, accounts);
      return updated;
    });
  }

  async readSecret(id: string): Promise<AccountSecret> {
    const parsed = JSON.parse(await fs.readFile(this.accountSecretPath(id), "utf8"));
    return accountSecretSchema.parse(parsed);
  }

  async writeSecret(id: string, secret: AccountSecret): Promise<void> {
    await this.ensureSecretsDir();
    const value = `${JSON.stringify(accountSecretSchema.parse(secret))}\n`;
    const destination = this.accountSecretPath(id);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, value, { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
  }

  async rejectedRefresh(id: string, refreshToken: string): Promise<RefreshRejection | null> {
    const value = await this.kv.get(this.rejectedRefreshKey(id));
    if (value === undefined) return null;
    const rejected = rejectedRefreshSchema.parse(value);
    return {
      message: rejected.message,
      sameToken: rejected.fingerprint === refreshTokenFingerprint(refreshToken),
    };
  }

  async recordRejectedRefresh(id: string, refreshToken: string, message: string): Promise<void> {
    await this.serialized(async () => {
      if (!(await this.list()).some((account) => account.id === id)) return;
      await this.kv.set(this.rejectedRefreshKey(id), {
        fingerprint: refreshTokenFingerprint(refreshToken),
        message,
      });
    });
  }

  async clearRejectedRefresh(id: string): Promise<void> {
    await this.kv.delete(this.rejectedRefreshKey(id));
  }

  private rejectedRefreshKey(id: string): string {
    return `${REJECTED_REFRESH_PREFIX}${z.string().uuid().parse(id)}`;
  }

  private accountSecretPath(id: string): string {
    z.string().uuid().parse(id);
    return path.join(this.secretsDir, `account-${id}.json`);
  }

  private async serialized<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.mutationLock ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.mutationLock = tail;
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.mutationLock === tail) this.mutationLock = null;
    }
  }
}

/** A plugin's installedAt (null when bb reports none), or "absent" when it is not installed. */
export type PluginInstallation = number | null | "absent";

export interface PluginInstallations {
  /** Installed plugin ids, for bulk reconciliation. */
  installed: () => Promise<ReadonlySet<string>>;
  /** One plugin's installation; rejects when bb cannot say. */
  installation: (pluginId: string) => Promise<PluginInstallation>;
}

export class HubTokenStore {
  private readonly hostLocks = new Map<string, Promise<void>>();
  private readonly tokens = new Map<string, StoredHubToken>();
  private readonly persistedLastUsedAt = new Map<string, number | null>();
  private initialization: Promise<void> | null = null;

  /**
   * @param plugins with it, a plugin token authenticates only while its plugin is installed with
   * the installation it was issued to; otherwise the token is removed.
   */
  constructor(
    private readonly secretsDir: string,
    private readonly now: () => number = Date.now,
    private readonly plugins: PluginInstallations | null = null,
  ) {}

  async initialize(): Promise<void> {
    this.initialization ??= this.load();
    await this.initialization;
  }

  private async load(): Promise<void> {
    await fs.mkdir(this.secretsDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.secretsDir, 0o700);
    const names = await fs.readdir(this.secretsDir);
    for (const name of names) {
      if (!name.startsWith(HUB_TOKEN_PREFIX) || !name.endsWith(".json")) continue;
      const token = storedHubTokenSchema.parse(
        JSON.parse(await fs.readFile(path.join(this.secretsDir, name), "utf8")),
      );
      this.tokens.set(token.hostId, token);
      this.persistedLastUsedAt.set(token.hostId, token.lastUsedAt);
    }
  }

  async forHost(hostId: string): Promise<string> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const existing = this.read(hostId);
      if (existing !== null) return existing.value;
      const created = this.create(hostId);
      await this.write(hostId, created);
      return created.value;
    });
  }

  async rotate(hostId: string): Promise<HubTokenSummary> {
    await this.initialize();
    return this.serialized(hostId, async () => {
      const current = this.read(hostId);
      const now = this.now();
      const next = this.create(hostId);
      if (current !== null) {
        next.previous = [
          { value: current.value, expiresAt: now + HUB_TOKEN_GRACE_MS },
          ...current.previous.filter((token) => token.expiresAt > now),
        ];
      }
      await this.write(hostId, next);
      return this.summary(next);
    });
  }

  async authenticate(presented: string | null): Promise<string | null> {
    if (presented === null) return null;
    await this.initialize();
    const now = this.now();
    let matchedHostId: string | null = null;
    for (const token of this.readAll()) {
      if (matchesStoredToken(token, presented, now)) matchedHostId = token.hostId;
    }
    if (matchedHostId === null) return null;
    if (!(await this.pluginInstallationMatches(matchedHostId))) return null;
    return this.serialized(matchedHostId, async () => {
      const matched = this.read(matchedHostId);
      if (matched === null || !matchesStoredToken(matched, presented, this.now())) return null;
      const usedAt = this.now();
      const next = storedHubTokenSchema.parse({
        ...matched,
        lastUsedAt: usedAt,
        previous: matched.previous.filter((token) => token.expiresAt > usedAt),
      });
      const persistedAt = this.persistedLastUsedAt.get(matched.hostId) ?? null;
      if (persistedAt === null || usedAt - persistedAt >= HUB_TOKEN_LAST_USED_PERSIST_MS) {
        await this.write(matched.hostId, next);
      } else {
        this.tokens.set(matched.hostId, next);
      }
      return matched.hostId;
    });
  }

  async list(): Promise<HubTokenSummary[]> {
    await this.reconcilePlugins();
    return this.readAll()
      .map((token) => this.summary(token))
      .sort((left, right) => left.hostId.localeCompare(right.hostId));
  }

  /** Removes machine tokens for hosts no longer enrolled; plugin tokens are left alone. */
  async prune(hostIds: readonly string[]): Promise<void> {
    const enrolled = new Set(hostIds);
    await this.pruneWhere((principal) => !isPluginPrincipal(principal) && !enrolled.has(principal));
  }

  /**
   * A plugin's token, bound to the plugin's current installation. A token issued to an earlier
   * installation of the same plugin id is replaced.
   */
  async forPlugin(principal: string): Promise<string> {
    const pluginId = pluginIdOf(principal);
    if (pluginId === null) throw new Error(`${principal} is not a plugin principal.`);
    const installation = this.plugins === null ? null : await this.plugins.installation(pluginId);
    if (installation === "absent") throw new Error(`Plugin ${pluginId} is not installed.`);
    await this.initialize();
    return this.serialized(principal, async () => {
      const existing = this.read(principal);
      if (existing !== null && (existing.installedAt ?? null) === installation) {
        return existing.value;
      }
      const created = storedHubTokenSchema.parse({
        ...this.create(principal),
        installedAt: installation,
      });
      await this.write(principal, created);
      return created.value;
    });
  }

  /**
   * Removes the tokens of plugins that are no longer installed. Lists installed plugins only when
   * a plugin token is stored; a failed listing leaves the tokens for the next call.
   */
  async reconcilePlugins(): Promise<void> {
    await this.initialize();
    if (this.plugins === null) return;
    if (![...this.tokens.keys()].some(isPluginPrincipal)) return;
    const installed = await this.plugins.installed().catch(() => null);
    if (installed !== null) await this.prunePlugins([...installed]);
  }

  /**
   * Fails closed: a plugin token authenticates only while bb reports its plugin installed with the
   * installation the token was issued to. A token for a removed or reinstalled plugin is deleted;
   * one bb cannot check is refused and kept.
   */
  private async pluginInstallationMatches(principal: string): Promise<boolean> {
    const pluginId = pluginIdOf(principal);
    if (pluginId === null || this.plugins === null) return true;
    let installation: PluginInstallation;
    try {
      installation = await this.plugins.installation(pluginId);
    } catch {
      return false;
    }
    const matches = (token: StoredHubToken | null) =>
      token !== null && installation !== "absent" && (token.installedAt ?? null) === installation;
    if (matches(this.read(principal))) return true;
    await this.serialized(principal, async () => {
      // A token issued meanwhile for the current installation stays.
      const current = this.read(principal);
      if (current === null || matches(current)) return;
      await fs.rm(this.tokenPath(principal), { force: true });
      this.tokens.delete(principal);
      this.persistedLastUsedAt.delete(principal);
    });
    return false;
  }

  /** Removes the tokens of plugins that are not in `pluginIds`. */
  async prunePlugins(pluginIds: readonly string[]): Promise<void> {
    const installed = new Set(pluginIds);
    await this.pruneWhere((principal) => {
      const pluginId = pluginIdOf(principal);
      return pluginId !== null && !installed.has(pluginId);
    });
  }

  private async pruneWhere(stale: (principal: string) => boolean): Promise<void> {
    await this.initialize();
    const pruned = [...this.tokens.keys()].filter(stale);
    await Promise.all(
      pruned.map((hostId) =>
        this.serialized(hostId, async () => {
          await fs.rm(this.tokenPath(hostId), { force: true });
          this.tokens.delete(hostId);
          this.persistedLastUsedAt.delete(hostId);
        }),
      ),
    );
  }

  private create(hostId: string): StoredHubToken {
    return storedHubTokenSchema.parse({
      hostId,
      value: randomBytes(32).toString("base64url"),
      mintedAt: this.now(),
      lastUsedAt: null,
      previous: [],
    });
  }

  private summary(token: StoredHubToken): HubTokenSummary {
    return hubTokenSummarySchema.parse({
      hostId: token.hostId,
      hostName: null,
      mintedAt: token.mintedAt,
      lastUsedAt: token.lastUsedAt,
    });
  }

  private read(hostId: string): StoredHubToken | null {
    const token = this.tokens.get(hostId);
    if (token === undefined) return null;
    const previous = token.previous.filter((candidate) => candidate.expiresAt > this.now());
    if (previous.length === token.previous.length) return token;
    const pruned = storedHubTokenSchema.parse({ ...token, previous });
    this.tokens.set(hostId, pruned);
    return pruned;
  }

  private readAll(): StoredHubToken[] {
    return [...this.tokens.keys()].flatMap((hostId) => {
      const token = this.read(hostId);
      return token === null ? [] : [token];
    });
  }

  private async write(hostId: string, token: StoredHubToken): Promise<void> {
    await this.initialize();
    const destination = this.tokenPath(hostId);
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await this.writeFile(temporary, token);
    await fs.rename(temporary, destination);
    await fs.chmod(destination, 0o600);
    this.tokens.set(hostId, token);
    this.persistedLastUsedAt.set(hostId, token.lastUsedAt);
  }

  private async writeFile(file: string, token: StoredHubToken): Promise<void> {
    await fs.writeFile(file, `${JSON.stringify(storedHubTokenSchema.parse(token))}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  private tokenPath(hostId: string): string {
    const safeHostId = z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/u)
      .parse(hostId);
    return path.join(this.secretsDir, `${HUB_TOKEN_PREFIX}${safeHostId}.json`);
  }

  private async serialized<T>(hostId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.hostLocks.get(hostId) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.hostLocks.set(hostId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.hostLocks.get(hostId) === tail) this.hostLocks.delete(hostId);
    }
  }
}

function matchesStoredToken(token: StoredHubToken, presented: string, now: number): boolean {
  const currentMatches = safeTokenEqual(presented, token.value);
  let previousMatches = false;
  for (const previous of token.previous) {
    const equal = safeTokenEqual(presented, previous.value);
    if (previous.expiresAt > now && equal) previousMatches = true;
  }
  return currentMatches || previousMatches;
}

export class RoutingStore {
  constructor(
    private readonly kv: PluginKvStorage,
    private readonly now: () => number = Date.now,
  ) {}

  async isBypassed(threadId: string): Promise<boolean> {
    return (await this.kv.get(this.bypassKey(threadId))) === true;
  }

  async isProviderEnabled(provider: PoolProvider): Promise<boolean> {
    return (await this.kv.get(`routing.${provider}`)) !== false;
  }

  async setProviderEnabled(provider: PoolProvider, enabled: boolean): Promise<void> {
    await this.kv.set(`routing.${provider}`, enabled);
  }

  async setBypassed(threadId: string, bypassed: boolean): Promise<void> {
    if (bypassed) await this.kv.set(this.bypassKey(threadId), true);
    else await this.kv.delete(this.bypassKey(threadId));
  }

  async recordRouted(threadId: string, hostId: string): Promise<void> {
    await this.kv.set(this.routedKey(threadId), {
      hostId,
      routedAt: this.now(),
    });
  }

  async listRoutedSince(cutoff: number): Promise<RoutedThread[]> {
    const routed: RoutedThread[] = [];
    for (const key of await this.kv.list("routed:")) {
      const value = routedThreadSchema.parse(await this.kv.get(key));
      if (value.routedAt < cutoff) {
        await this.kv.delete(key);
        continue;
      }
      routed.push({ threadId: key.slice("routed:".length), ...value });
    }
    return routed;
  }

  private bypassKey(threadId: string): string {
    return `bypass:${z.string().min(1).parse(threadId)}`;
  }

  private routedKey(threadId: string): string {
    return `routed:${z.string().min(1).parse(threadId)}`;
  }
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

const quotaRowSchema = z.object({
  account_id: z.string().uuid(),
  representative_claim: z.string().nullable(),
  bucket_exhaustion_json: z.string(),
  family_weekly_json: z.string(),
  limit_windows_json: z.string(),
  extra_usage_json: z.string(),
  usage_restriction_json: z.string(),
  observed_at: z.number().int().nullable(),
  held_until: z.number().int().nullable(),
  error: z.string().nullable(),
});

const EMPTY_QUOTA = {
  usageRestriction: null,
  extraUsage: null,
  representativeClaim: null,
  familyWeekly: EMPTY_FAMILY_WEEKLY,
  limitWindows: [],
  observedAt: null,
  heldUntil: null,
  error: null,
};

export class QuotaStore {
  constructor(private readonly db: Database.Database) {}

  get(accountId: string): AccountQuota {
    const row = quotaRowSchema
      .optional()
      .parse(this.db.prepare("SELECT * FROM account_quota WHERE account_id = ?").get(accountId));
    if (row === undefined) {
      return quotaSchema.parse({ accountId, ...EMPTY_QUOTA });
    }
    return quotaSchema.parse({
      accountId: row.account_id,
      representativeClaim: row.representative_claim,
      familyWeekly: JSON.parse(row.family_weekly_json),
      limitWindows: JSON.parse(row.limit_windows_json),
      extraUsage: JSON.parse(row.extra_usage_json),
      usageRestriction: JSON.parse(row.usage_restriction_json),
      observedAt: row.observed_at,
      heldUntil: row.held_until,
      error: row.error,
    });
  }

  put(quota: AccountQuota): void {
    const value = quotaSchema.parse(quota);
    this.db
      .prepare(
        `INSERT INTO account_quota (
          account_id, representative_claim, bucket_exhaustion_json,
          family_weekly_json, limit_windows_json, extra_usage_json, usage_restriction_json, observed_at, held_until, error
        ) VALUES (?, ?, '{}', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          representative_claim = excluded.representative_claim,
          family_weekly_json = excluded.family_weekly_json,
          limit_windows_json = excluded.limit_windows_json,
          extra_usage_json = excluded.extra_usage_json,
          usage_restriction_json = excluded.usage_restriction_json,
          observed_at = excluded.observed_at,
          held_until = excluded.held_until,
          error = excluded.error`,
      )
      .run(
        value.accountId,
        value.representativeClaim,
        JSON.stringify(value.familyWeekly),
        JSON.stringify(value.limitWindows),
        JSON.stringify(value.extraUsage),
        JSON.stringify(value.usageRestriction),
        value.observedAt,
        value.heldUntil,
        value.error,
      );
  }

  remove(accountId: string): void {
    this.db.prepare("DELETE FROM account_quota WHERE account_id = ?").run(accountId);
  }
}

const affinityRowSchema = z.object({
  affinity_key: z.string(),
  account_id: z.string().uuid(),
  last_used_at: z.number().int(),
});

const activeAccountRowSchema = z.object({
  provider: providerSchema,
  account_id: z.string().uuid(),
});

export interface AccountBinding {
  accountId: string;
  lastUsedAt: number;
}

export class PoolAffinityStore {
  constructor(private readonly db: Database.Database) {}

  loadBindings(since: number, limit: number): Map<string, AccountBinding> {
    this.db.prepare("DELETE FROM pool_affinity WHERE last_used_at <= ?").run(since);
    this.db
      .prepare(
        `DELETE FROM pool_affinity WHERE affinity_key NOT IN (
        SELECT affinity_key FROM pool_affinity ORDER BY last_used_at DESC, rowid DESC LIMIT ?
      )`,
      )
      .run(limit);
    return new Map(
      z
        .array(affinityRowSchema)
        .parse(this.db.prepare("SELECT * FROM pool_affinity ORDER BY last_used_at, rowid").all())
        .map((row) => [
          row.affinity_key,
          { accountId: row.account_id, lastUsedAt: row.last_used_at },
        ]),
    );
  }

  loadActiveAccounts(): Map<PoolProvider, { accountId: string }> {
    return new Map(
      z
        .array(activeAccountRowSchema)
        .parse(this.db.prepare("SELECT * FROM pool_active_account").all())
        .map((row) => [row.provider, { accountId: row.account_id }]),
    );
  }

  putBinding(key: string, binding: AccountBinding): void {
    this.db
      .prepare(
        `INSERT INTO pool_affinity (affinity_key, account_id, last_used_at) VALUES (?, ?, ?)
       ON CONFLICT(affinity_key) DO UPDATE SET account_id = excluded.account_id, last_used_at = excluded.last_used_at`,
      )
      .run(key, binding.accountId, binding.lastUsedAt);
  }

  removeBinding(key: string): void {
    this.db.prepare("DELETE FROM pool_affinity WHERE affinity_key = ?").run(key);
  }

  putActiveAccount(provider: PoolProvider, accountId: string): void {
    this.db
      .prepare(
        `INSERT INTO pool_active_account (provider, account_id) VALUES (?, ?)
       ON CONFLICT(provider) DO UPDATE SET account_id = excluded.account_id`,
      )
      .run(provider, accountId);
  }
}

/**
 * Named versions of the quota database: version N has the first N `QUOTA_MIGRATIONS`
 * applied. Upgrade tests seed a database at one of these.
 */
export const QUOTA_SCHEMA_VERSION = {
  /** Claude's five-hour and seven-day quota still live in their own columns. */
  claudeWindowColumns: 6,
  /** Antigravity routing rows may remain from before BBP-271. */
  antigravityRouting: 7,
} as const;

export const QUOTA_MIGRATIONS = [
  `CREATE TABLE account_quota (
    account_id TEXT PRIMARY KEY,
    five_hour_utilization REAL,
    five_hour_reset_at INTEGER,
    five_hour_status TEXT,
    seven_day_utilization REAL,
    seven_day_reset_at INTEGER,
    seven_day_status TEXT,
    representative_claim TEXT,
    bucket_exhaustion_json TEXT NOT NULL DEFAULT '{}',
    observed_at INTEGER,
    held_until INTEGER,
    error TEXT
  )`,
  `ALTER TABLE account_quota ADD COLUMN family_weekly_json TEXT NOT NULL DEFAULT '{"fable":null,"sonnet":null,"opus":null,"haiku":null,"other":null}'`,
  `ALTER TABLE account_quota ADD COLUMN limit_windows_json TEXT NOT NULL DEFAULT '[]'`,
  `CREATE TABLE pool_affinity (
    affinity_key TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE TABLE pool_active_account (
    provider TEXT PRIMARY KEY,
    account_id TEXT NOT NULL
  )`,
  `ALTER TABLE account_quota ADD COLUMN extra_usage_json TEXT NOT NULL DEFAULT 'null'`,
  `ALTER TABLE account_quota ADD COLUMN usage_restriction_json TEXT NOT NULL DEFAULT 'null'`,
  `UPDATE account_quota SET limit_windows_json = (
    SELECT json_group_array(json(entry)) FROM (
      SELECT json_object(
        'slot', 'primary', 'windowMinutes', 300,
        'utilization', five_hour_utilization, 'resetAt', five_hour_reset_at,
        'status', five_hour_status, 'observedAt', coalesce(observed_at, 0),
        'source', 'header'
      ) AS entry
      WHERE five_hour_utilization IS NOT NULL
        OR five_hour_reset_at IS NOT NULL
        OR five_hour_status IS NOT NULL
      UNION ALL
      SELECT json_object(
        'slot', 'secondary', 'windowMinutes', 10080,
        'utilization', seven_day_utilization, 'resetAt', seven_day_reset_at,
        'status', seven_day_status, 'observedAt', coalesce(observed_at, 0),
        'source', 'header'
      )
      WHERE seven_day_utilization IS NOT NULL
        OR seven_day_reset_at IS NOT NULL
        OR seven_day_status IS NOT NULL
    )
  )
  WHERE limit_windows_json = '[]';
  UPDATE account_quota SET
    five_hour_utilization = NULL, five_hour_reset_at = NULL,
    five_hour_status = NULL, seven_day_utilization = NULL,
    seven_day_reset_at = NULL, seven_day_status = NULL`,
  // BBP-271 retired the Antigravity provider; its rows would no longer parse.
  `DELETE FROM pool_active_account WHERE provider NOT IN ('claude', 'codex');
  DELETE FROM pool_affinity WHERE affinity_key LIKE '["antigravity",%'`,
];
