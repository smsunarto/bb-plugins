import { expect, onTestFinished, test } from "vite-plus/test";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_SERVICE,
  createAntigravityAccounts,
  LEGACY,
  signInInfo,
  UNIFIED,
} from "./antigravity-accounts.ts";
import type { Keyring } from "./keyring.ts";
import { fileSignIns, type SavedSignIns } from "./saved-sign-ins.ts";

/** An agy sign-in payload for `email`; `n` stands in for a refreshed token. */
function signIn(email: string, n = 1, plan?: string): string {
  return JSON.stringify({
    token: { access_token: `at-${email}-${n}`, refresh_token: `rt-${email}` },
    auth_method: "consumer",
    id_token_email: email,
    ...(plan ? { unified: true, tier_display_name: plan } : {}),
  });
}

function fakes(items: { unified?: string; legacy?: string } = {}) {
  const store = new Map<string, string>();
  const key = (account: string) => `${AGY_SERVICE}\n${account}`;
  if (items.unified) store.set(key(UNIFIED), items.unified);
  if (items.legacy) store.set(key(LEGACY), items.legacy);
  const writes: string[] = [];
  const keyring: Keyring = {
    read: async (service, account) =>
      service === AGY_SERVICE ? (store.get(key(account)) ?? null) : null,
    write: async (_service, account, _label, value) => {
      writes.push(account);
      store.set(key(account), value);
    },
  };
  const savedStore = new Map<string, string>();
  const saved: SavedSignIns = {
    read: async (email) => savedStore.get(email) ?? null,
    write: async (email, value) => {
      savedStore.set(email, value);
    },
    remove: async (email) => {
      savedStore.delete(email);
    },
  };
  const billsCloud = { now: false };
  const kvStore = new Map<string, unknown>();
  const kv = {
    get: async <T>(k: string) => kvStore.get(k) as T | undefined,
    set: async (k: string, v: unknown) => {
      kvStore.set(k, structuredClone(v));
    },
  };
  return {
    deps: { keyring, saved, kv, cloud: async () => billsCloud.now },
    billsCloud,
    keyring,
    writes,
    savedStore,
    unified: () => store.get(key(UNIFIED)) ?? null,
    legacy: () => store.get(key(LEGACY)) ?? null,
    setUnified: (value: string): void => {
      store.set(key(UNIFIED), value);
    },
    /** What agy signs in as. */
    agyEmail: () =>
      signInInfo(store.get(key(UNIFIED)) ?? store.get(key(LEGACY)) ?? "")?.email ?? null,
  };
}

/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");
const A = address("a");
const U = address("ultra");
const ULTRA = "Google AI Ultra";
const list = (...entries: Array<[string, string | null]>) =>
  entries.map(([email, plan]) => ({ email, plan }));

test("sign-in payloads give their email and plan, never from bad input", () => {
  expect(signInInfo(signIn(A.toUpperCase()))).toEqual({ email: A, plan: null });
  expect(signInInfo(signIn(U, 1, ULTRA))).toEqual({ email: U, plan: ULTRA });
  expect(signInInfo(`go-keyring-base64:${Buffer.from(signIn(A)).toString("base64")}`)?.email).toBe(
    A,
  );
  expect(signInInfo("not json")).toBeNull();
  expect(signInInfo(JSON.stringify({ id_token_email: "no-at-sign" }))).toBeNull();
});

test("the unified item is what agy uses; the older item counts only without it", async () => {
  const both = fakes({ legacy: signIn(A), unified: signIn(U, 1, ULTRA) });
  expect(await createAntigravityAccounts(both.deps).reconcile()).toEqual({
    accounts: list([U, ULTRA]),
    active: U,
    picked: null,
  });
  const old = fakes({ legacy: signIn(A) });
  expect(await createAntigravityAccounts(old.deps).reconcile()).toEqual({
    accounts: list([A, null]),
    active: A,
    picked: null,
  });
  expect(await createAntigravityAccounts(fakes().deps).reconcile()).toEqual({
    accounts: [],
    active: null,
    picked: null,
  });
});

test("switching writes only the unified item, keeping the outgoing sign-in first", async () => {
  const f = fakes({ legacy: signIn(A) });
  const store = createAntigravityAccounts(f.deps);
  await store.reconcile();
  expect(await store.signIn(async () => f.setUnified(signIn(U, 1, ULTRA)))).toBe(U);
  expect(await store.reconcile()).toEqual({
    accounts: list([A, null], [U, ULTRA]),
    active: U,
    picked: U,
  });

  // agy refreshed the Ultra token before the switch.
  f.setUnified(signIn(U, 2, ULTRA));
  await store.use(A);
  // An automatic choice ends the pick.
  expect(await store.reconcile()).toMatchObject({ active: A, picked: null });
  expect(f.agyEmail()).toBe(A);
  expect(f.savedStore.get(U)).toBe(signIn(U, 2, ULTRA));

  await store.use(U);
  expect(f.unified()).toBe(signIn(U, 2, ULTRA));
  expect(f.legacy()).toBe(signIn(A));
  expect(f.writes.every((write) => write === UNIFIED)).toBe(true);
});

test("a stale session's write-back is kept for its account and the selected one is restored", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  // An Ultra session from before the switch refreshes and writes back.
  f.setUnified(signIn(U, 2, ULTRA));
  expect((await store.reconcile()).active).toBe(A);
  expect(f.agyEmail()).toBe(A);
  expect(f.savedStore.get(U)).toBe(signIn(U, 2, ULTRA));

  // While Google Cloud is billed the item is left alone, but the sign-in is still kept.
  f.billsCloud.now = true;
  f.setUnified(signIn(U, 3, ULTRA));
  expect((await store.reconcile()).active).toBe(U);
  expect(f.agyEmail()).toBe(U);
  expect(f.savedStore.get(U)).toBe(signIn(U, 3, ULTRA));
  f.billsCloud.now = false;
  expect((await store.reconcile()).active).toBe(A);
});

test("more than twenty accounts stay saved", async () => {
  const f = fakes({ unified: signIn(address("n0")) });
  const store = createAntigravityAccounts(f.deps);
  for (let i = 0; i <= 24; i++) {
    await store.signIn(async () => f.setUnified(signIn(address(`n${i}`))));
  }
  expect((await store.reconcile()).accounts.length).toBe(25);
});

test("a keyring that drops secrets never loses an account", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  // The keyring loses agy's item: agy is signed out, both accounts stay saved.
  f.setUnified("");
  expect(await store.reconcile()).toMatchObject({
    accounts: list([U, ULTRA], [A, null]),
    active: null,
  });
  await store.use(U);
  expect(f.agyEmail()).toBe(U);

  const failing = fakes({ unified: signIn(U, 1, ULTRA) });
  failing.keyring.write = async () => {
    throw new Error("The keyring didn't keep the saved sign-in");
  };
  const broken = createAntigravityAccounts(failing.deps);
  await broken.signIn(async () => failing.setUnified(signIn(A)));
  await expect(broken.use(U)).rejects.toThrow("didn't keep");
  expect(failing.agyEmail()).toBe(A);
  expect(failing.savedStore.get(U)).toBe(signIn(U, 1, ULTRA));
});

test("unknown accounts fail; only inactive ones can be removed; unsaved ones drop out", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.signIn(async () => f.setUnified(signIn(A)));
  await expect(store.use(address("c"))).rejects.toThrow("not a saved account");
  await expect(store.remove(A)).rejects.toThrow("Switch to another account");
  await store.remove(U);
  expect(await store.reconcile()).toMatchObject({ accounts: list([A, null]), active: A });
  expect(f.savedStore.has(U)).toBe(false);

  f.savedStore.set(U, signIn(U, 1, ULTRA));
  await store.signIn(async () => f.setUnified(signIn(U, 1, ULTRA)));
  f.savedStore.delete(A);
  expect(await store.reconcile()).toMatchObject({ accounts: list([U, ULTRA]), active: U });
});

test("an unchanged state writes nothing", async () => {
  const f = fakes({ unified: signIn(U, 1, ULTRA) });
  const store = createAntigravityAccounts(f.deps);
  await store.reconcile();
  await store.reconcile();
  await store.use(U);
  expect(f.writes).toEqual([]);
});

test("saved sign-ins are 0600 files that read back what was written", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  await files.write(U, signIn(U, 1, ULTRA));
  expect(await files.read(U)).toBe(signIn(U, 1, ULTRA));
  const mode = (await stat(join(dir, "antigravity-sign-ins", `${encodeURIComponent(U)}.json`)))
    .mode;
  expect(mode & 0o777).toBe(0o600);
  expect(await files.read(A)).toBeNull();
  await files.remove(U);
  expect(await files.read(U)).toBeNull();
});

test("a file error names no account and leaves no sign-in behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  // A folder where the account's file belongs: it can't be read, replaced or removed as one.
  const folder = join(dir, "antigravity-sign-ins");
  await mkdir(join(folder, `${encodeURIComponent(A)}.json`, "in-the-way"), { recursive: true });
  for (const attempt of [
    () => files.read(A),
    () => files.write(A, signIn(A)),
    () => files.remove(A),
  ]) {
    const error = await attempt().then(
      () => null,
      (reason: unknown) => reason as Error,
    );
    expect(error?.message).toMatch(/^Couldn't .+ \([A-Z_]+\)$/);
    expect(error?.message).not.toContain("invalid");
  }
  expect(await readdir(folder)).toEqual([`${encodeURIComponent(A)}.json`]);
});

test("a damaged saved sign-in is not taken for a missing one, and unreadable files name no account", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ks-signins-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const files = fileSignIns(() => dir);
  const folder = join(dir, "antigravity-sign-ins");
  expect(await files.read(A)).toBeNull();
  await files.write(A, "value");
  expect(await files.read(A)).toBe("value");
  const [file] = await readdir(folder);
  await writeFile(join(folder, file!), "{ damaged");
  expect(await files.read(A)).toBe("");
  if (process.getuid?.() !== 0) {
    await chmod(join(folder, file!), 0);
    const error = await files.read(A).catch((cause: unknown) => cause);
    expect(String(error)).toBe("Error: Couldn't read a saved sign-in (EACCES)");
  }
});
