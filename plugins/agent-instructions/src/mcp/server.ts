import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { GATEWAY } from "../shared/gateway.ts";
import { isNotFound } from "../shared/not-found.ts";
import type { LocalServer, McpHealth, McpServer, MoveResult, SignInStart } from "./contract.ts";
import { removeServer, SettingsEditError, type SettingsSource } from "./settings-file.ts";

/**
 * bb's MCP connections, reached through the built-in gateway plugin's own RPC, plus the servers
 * the agents' settings files still define for themselves. Header values pass through to the
 * gateway and are never returned, logged, or stored here.
 */

const HEALTH_TTL_MS = 5 * 60_000;
const SCAN_TTL_MS = 60_000;
const CALL_MS = 30_000;
const EDIT_TRIES = 3;

const connectionSchema = z.looseObject({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  /** Empty when it runs a command. */
  url: z.string(),
  /** bb 0.52.0 has no such field, and no such connections. */
  command: z
    .looseObject({ command: z.string(), args: z.array(z.string()) })
    .nullable()
    .optional(),
  enabled: z.boolean(),
  homeProjectId: z.string().nullable(),
  signIn: z.looseObject({ needsMoreAccess: z.boolean() }).nullable(),
});
type Connection = z.infer<typeof connectionSchema>;
const probeSchema = z.union([
  z.looseObject({ ok: z.literal(true) }),
  z.looseObject({ ok: z.literal(false), reason: z.string(), error: z.string() }),
]);
const foundSchema = z.looseObject({
  key: z.string(),
  name: z.string(),
  transport: z.string(),
  url: z.string().nullable(),
  source: z.string(),
  agent: z.string(),
  path: z.string(),
  needsValues: z.array(z.string()),
  reason: z.string().nullable(),
  existing: z.string().nullable(),
});
type Found = {
  key: string;
  name: string;
  url: string | null;
  /** Null for a format this module can't edit. */
  source: SettingsSource | null;
  agent: string;
  path: string;
  needsValues: string[];
  reason: string | null;
  existing: string | null;
};

const SOURCES: Record<string, { source: SettingsSource; agent: string }> = {
  "claude-user": { source: "claude-user", agent: "claude-code" },
  "claude-project": { source: "mcp-json", agent: "claude-code" },
  "mcp-json": { source: "mcp-json", agent: "claude-code" },
  "codex-config": { source: "codex-config", agent: "codex" },
  opencode: { source: "opencode", agent: "opencode" },
  gemini: { source: "gemini", agent: "gemini" },
  cursor: { source: "cursor", agent: "cursor" },
};

/**
 * bb itself takes local commands since 0.52.1 and refused them before. Moving one from here would
 * also need its environment's values and the person's approval of what it runs.
 */
const LOCAL_COMMAND = "Runs as a local command, which Move to bb can't move";

/** One address for the same server however it is written. */
function sameAddress(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.href.replace(/\/$/, "");
  } catch {
    return url;
  }
}

const looksSecret = (segment: string) =>
  /^(?:sk|rk|pk|ghp|gho|xox|eyJ)[-_]?/.test(segment)
    ? segment.length > 12
    : segment.length >= 24 && /\d/.test(segment) && /[a-z]/i.test(segment);

/** An address safe to show: no user, query or fragment, and no path part that looks like a key. */
export function displayAddress(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    const path = pathname
      .split("/")
      .map((segment) => (looksSecret(segment) ? "…" : segment))
      .join("/");
    return `${protocol}//${host}${path === "/" ? "" : path}`;
  } catch {
    return "Address bb can't read";
  }
}

const SECRET_NAME = /token|key|secret|auth|passw|credential|bearer|cookie/i;
const secretArgument = (value: string) =>
  /^(?:(?:sk|rk|pk|gh[a-z]|github_pat|xox[a-z])[-_]|eyJ).{8}/.test(value) ||
  /^[\da-f]{32,}$/i.test(value) ||
  (/^[\w+=.-]{20,}$/.test(value) &&
    [/[a-z]/, /[A-Z]/, /\d/].every((letters) => letters.test(value)));

function displayArgument(argument: string): string {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(argument)) return displayAddress(argument);
  // `--token=…`, `API_KEY=…` and `Authorization: …`.
  const [, name, value] = /^(-*[\w.-]+(?:=|:\s*))(.+)$/s.exec(argument) ?? [];
  if (name !== undefined && value !== undefined)
    return name + (SECRET_NAME.test(name) ? "…" : displayArgument(value));
  return secretArgument(argument) ? "…" : argument;
}

/** A command line safe to show: what looks like a key is masked, wherever it is written. */
export function displayCommand({ command, args }: { command: string; args: string[] }): string {
  const shown = args.map((argument, index) => {
    const flag = args[index - 1] ?? "";
    const isValue = /^-[^=]*$/.test(flag) && SECRET_NAME.test(flag) && !argument.startsWith("-");
    return isValue ? "…" : displayArgument(argument);
  });
  return [command, ...shown].map((part) => (/[\s'"]/.test(part) ? `"${part}"` : part)).join(" ");
}

const toServer = (connection: Connection): McpServer => ({
  id: connection.id,
  slug: connection.slug,
  name: connection.name,
  ...(connection.command
    ? { address: null, command: displayCommand(connection.command) }
    : { address: displayAddress(connection.url) }),
  enabled: connection.enabled,
  signedIn: connection.signIn !== null,
  needsMoreAccess: connection.signIn?.needsMoreAccess ?? false,
  projectId: connection.homeProjectId,
});

const REFUSALS: Record<string, McpHealth["state"]> = {
  needs_sign_in: "sign-in",
  needs_approval: "approval",
};
const toHealth = (probe: z.infer<typeof probeSchema>): McpHealth =>
  probe.ok
    ? { state: "ok", message: null }
    : { state: REFUSALS[probe.reason] ?? "unreachable", message: probe.error };

const cursorSchema = z.looseObject({
  mcpServers: z
    .record(
      z.string(),
      z.looseObject({
        url: z.string().optional(),
        headers: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

export function openMcp(bb: BbPluginApi) {
  const health = new Map<string, { at: number; value: McpHealth }>();
  const scans = new Map<string, { at: number; value: Promise<Scan> }>();
  type Scan = { found: Found[]; unreadable: { path: string; error: string }[] };

  const call = <T>(method: string, input: unknown, outputSchema: z.ZodType<T>): Promise<T> =>
    bb.sdk.plugins.callRpc({
      pluginId: GATEWAY,
      method,
      input: input as never,
      outputSchema,
      signal: AbortSignal.timeout(CALL_MS),
    });
  const connections = async () =>
    (
      await call(
        "connections.list",
        null,
        z.looseObject({ connections: z.array(connectionSchema) }),
      )
    ).connections;

  async function test(connection: string): Promise<McpHealth> {
    const value = toHealth(await call("connections.test", { connection }, probeSchema));
    health.set(connection, { at: Date.now(), value });
    return value;
  }

  /** Cursor's settings, which bb's own scan does not read. */
  async function cursorServers(hostId: string, all: Connection[]): Promise<Scan> {
    const home = (await bb.sdk.hosts.directory({ hostId })).directory;
    const at = win32.isAbsolute(home) && !posix.isAbsolute(home) ? win32 : posix;
    const path = at.join(home, ".cursor", "mcp.json");
    let content: string;
    try {
      const read = await bb.sdk.files.read({ hostId, path, rootPath: home });
      if (read.contentEncoding !== "utf8") throw new Error("not text");
      content = read.content;
    } catch (error) {
      if (isNotFound(error)) return { found: [], unreadable: [] };
      return { found: [], unreadable: [{ path, error: "Could not read this file." }] };
    }
    let servers: NonNullable<z.infer<typeof cursorSchema>["mcpServers"]>;
    try {
      servers = cursorSchema.parse(JSON.parse(content)).mcpServers ?? {};
    } catch {
      return { found: [], unreadable: [{ path, error: "Malformed configuration." }] };
    }
    const found = Object.entries(servers).map(([name, { url, headers }]): Found => {
      const same =
        url === undefined ? undefined : all.find((c) => sameAddress(c.url) === sameAddress(url));
      return {
        key: `cursor_${createHash("sha256")
          .update(JSON.stringify([hostId, path, name, url]))
          .digest("base64url")}`,
        name,
        url: url ?? null,
        source: "cursor",
        agent: "Cursor",
        path,
        needsValues: Object.keys(headers ?? {}),
        reason: url === undefined ? LOCAL_COMMAND : null,
        existing: same?.slug ?? null,
      };
    });
    return { found, unreadable: [] };
  }

  async function scanNow(hostId: string): Promise<Scan> {
    const [{ found, unreadable }, cursor] = await Promise.all([
      call(
        "imports.scan",
        { hostId, projectPath: null },
        z.looseObject({
          found: z.array(foundSchema),
          unreadable: z.array(z.object({ path: z.string(), error: z.string() })),
        }),
      ),
      connections().then((all) => cursorServers(hostId, all)),
    ]);
    return {
      found: [
        ...found.map(
          ({
            key,
            name,
            transport,
            url,
            source,
            agent,
            path,
            needsValues,
            reason,
            existing,
          }): Found => ({
            key,
            name,
            url,
            source: SOURCES[source]?.source ?? null,
            agent,
            path,
            needsValues,
            reason: transport === "stdio" ? LOCAL_COMMAND : reason,
            existing,
          }),
        ),
        ...cursor.found,
      ],
      unreadable: [...unreadable, ...cursor.unreadable],
    };
  }

  function scan(hostId: string, fresh = false): Promise<Scan> {
    const cached = scans.get(hostId);
    if (!fresh && cached !== undefined && Date.now() - cached.at < SCAN_TTL_MS) return cached.value;
    const value = scanNow(hostId);
    scans.set(hostId, { at: Date.now(), value });
    // A failed scan is retried by the next reader instead of being remembered.
    value.catch(() => {
      if (scans.get(hostId)?.value === value) scans.delete(hostId);
    });
    return value;
  }

  const describe = (hostId: string, entry: Found): LocalServer => ({
    hostId,
    key: entry.key,
    name: entry.name,
    agent:
      Object.values(SOURCES).find(({ source }) => source === entry.source)?.agent ?? entry.agent,
    agentName: entry.agent,
    path: entry.path,
    address: entry.url === null ? null : displayAddress(entry.url),
    serverKey:
      entry.url === null
        ? null
        : createHash("sha256").update(sameAddress(entry.url)).digest("base64url").slice(0, 22),
    needsValues: entry.needsValues,
    // bb's scan gives a duplicate a reason too; `connection` already says that.
    reason: entry.existing === null ? entry.reason : null,
    connection: entry.existing,
  });

  /** Cuts one server out of the file that defines it, retrying when an agent rewrites the file. */
  async function removeCopy(hostId: string, entry: Found): Promise<void> {
    if (entry.source === null) throw new SettingsEditError(`Remove ${entry.name} by hand.`);
    const at = win32.isAbsolute(entry.path) && !posix.isAbsolute(entry.path) ? win32 : posix;
    const file = { hostId, path: entry.path, rootPath: at.dirname(entry.path) };
    for (let attempt = 0; attempt < EDIT_TRIES; attempt++) {
      const read = await bb.sdk.files.read(file);
      if (read.contentEncoding !== "utf8")
        throw new SettingsEditError(`${entry.path} is not text.`);
      const written = await bb.sdk.files.write({
        ...file,
        content: removeServer(read.content, entry.source, entry.name),
        expectedSha256: read.sha256,
      });
      if (written.outcome === "written") return;
    }
    throw new SettingsEditError(`${entry.path} kept changing while bb edited it. Try again.`);
  }

  async function removeCopies(
    places: readonly { hostId: string; key: string }[],
    allowed: (entry: Found) => boolean,
  ): Promise<{ removed: number; failed: string[] }> {
    const failed: string[] = [];
    let removed = 0;
    // One at a time: two copies can live in the same file.
    for (const { hostId, key } of places) {
      try {
        const entry = (await scan(hostId, true)).found.find((candidate) => candidate.key === key);
        // Already gone counts as done.
        if (entry === undefined) continue;
        if (!allowed(entry)) {
          failed.push(
            `${entry.name} in ${entry.agent} changed. Look at it again before removing it.`,
          );
          continue;
        }
        await removeCopy(hostId, entry);
        removed++;
      } catch (error) {
        failed.push(error instanceof Error ? error.message : String(error));
      } finally {
        scans.delete(hostId);
      }
    }
    bb.realtime.publish("mcpChanged", null);
    return { removed, failed };
  }

  const refuse = (message: string) => new Refusal({ code: "conflict", message });
  const changed = () => void bb.realtime.publish("mcpChanged", null);

  return {
    async mcpServers() {
      try {
        return { unavailable: null, servers: (await connections()).map(toServer) };
      } catch (error) {
        bb.log.warn(`mcp: could not read bb's connections: ${(error as Error).message}`);
        const off = isNotFound(error);
        return {
          unavailable: off
            ? "bb's MCP connections are turned off. Turn on the MCP connections experiment in bb's settings."
            : "bb's MCP connections did not answer.",
          servers: [],
        };
      }
    },

    async mcpMachines() {
      return (await bb.sdk.hosts.list()).map((host) => ({
        id: host.id,
        name: host.name,
        connected: host.status === "connected",
      }));
    },

    async mcpHealth({ connection, fresh }: { connection: string; fresh?: boolean | undefined }) {
      const cached = health.get(connection);
      if (!fresh && cached !== undefined && Date.now() - cached.at < HEALTH_TTL_MS)
        return cached.value;
      return test(connection);
    },

    async mcpTools({ connection }: { connection: string }) {
      const { tools, failed } = await call(
        "tools.list",
        { connection },
        z.looseObject({
          tools: z.array(
            z.looseObject({
              tool: z.string(),
              title: z.string().nullable(),
              description: z.string().nullable(),
              enabled: z.boolean(),
            }),
          ),
          failed: z.array(z.looseObject({ error: z.string() })),
        }),
      );
      if (tools.length === 0 && failed[0] !== undefined) throw refuse(failed[0].error);
      return {
        tools: tools.map(({ tool, title, description, enabled }) => ({
          name: tool,
          title,
          description,
          enabled,
        })),
      };
    },

    async mcpScan({ hostId, fresh }: { hostId: string; fresh?: boolean | undefined }) {
      const { found, unreadable } = await scan(hostId, fresh);
      return { hostId, found: found.map((entry) => describe(hostId, entry)), unreadable };
    },

    async mcpAdd({ name, url, token }: { name: string; url: string; token?: string | undefined }) {
      const added = await call(
        "connections.add",
        {
          name,
          url,
          ...(token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } }),
        },
        z.looseObject({ connection: connectionSchema, probe: probeSchema }),
      );
      const value = toHealth(added.probe);
      health.set(added.connection.id, { at: Date.now(), value });
      scans.clear();
      changed();
      return { connection: added.connection.id, health: value };
    },

    async mcpSetEnabled({ connection, enabled }: { connection: string; enabled: boolean }) {
      await call("connections.update", { connection, update: { enabled } }, z.unknown());
      changed();
      return null;
    },

    async mcpSetTool(input: { connection: string; tool: string; enabled: boolean }) {
      await call("tools.setEnabled", input, z.unknown());
      return null;
    },

    async mcpRemove({ connection }: { connection: string }) {
      await call("connections.remove", { connection }, z.unknown());
      health.delete(connection);
      scans.clear();
      changed();
      return null;
    },

    async mcpSignIn({
      connection,
      origin,
    }: {
      connection: string;
      origin?: string | undefined;
    }): Promise<SignInStart> {
      health.delete(connection);
      const begun = await call(
        "connections.signIn",
        { connection, ...(origin === undefined ? {} : { origin }) },
        z.union([
          z.looseObject({ status: z.literal("open"), authorizationUrl: z.string() }),
          z.looseObject({ status: z.literal("signed_in") }),
          z.looseObject({
            status: z.enum(["needs_client", "choose_server"]),
            message: z.string(),
          }),
        ]),
      );
      if (begun.status === "open") return { status: "open", url: begun.authorizationUrl };
      if (begun.status !== "signed_in") return { status: "settings", message: begun.message };
      // A page may have checked it while bb was signing in.
      health.delete(connection);
      changed();
      return { status: "signed-in" };
    },

    async mcpSignOut({ connection }: { connection: string }) {
      await call("connections.signOut", { connection }, z.unknown());
      health.delete(connection);
      changed();
      return null;
    },

    async mcpMove({
      places,
      values,
    }: {
      places: { hostId: string; key: string }[];
      values?: Record<string, string> | undefined;
    }): Promise<MoveResult> {
      const first = places[0]!;
      const entry = (await scan(first.hostId, true)).found.find(({ key }) => key === first.key);
      if (entry === undefined || entry.url === null)
        throw refuse(entry?.reason ?? "This server changed or is gone from the agent's settings.");
      let slug = entry.existing;
      let missing = entry.needsValues;
      if (slug === null && entry.source === "cursor") {
        const added = await call(
          "connections.add",
          { name: entry.name, url: entry.url },
          z.looseObject({ connection: connectionSchema }),
        );
        slug = added.connection.slug;
      } else if (slug === null) {
        const applied = await call(
          "imports.apply",
          { hostId: first.hostId, keys: [first.key] },
          z.looseObject({
            added: z.array(
              z.looseObject({ connection: connectionSchema, needsValues: z.array(z.string()) }),
            ),
            skipped: z.array(z.looseObject({ reason: z.string() })),
          }),
        );
        const added = applied.added[0];
        if (added === undefined)
          return {
            outcome: "failed",
            connection: null,
            message: applied.skipped[0]?.reason ?? "bb did not take this server.",
            next: null,
          };
        slug = added.connection.slug;
        missing = added.needsValues;
      }
      const given = Object.fromEntries(
        Object.entries(values ?? {}).filter(([name]) => missing.includes(name)),
      );
      if (Object.keys(given).length > 0)
        await call("connections.setHeaderValues", { connection: slug, values: given }, z.unknown());
      scans.delete(first.hostId);
      changed();
      const state = await test(slug);
      // bb's copy must answer before the one that works today goes away.
      if (state.state !== "ok") {
        const lacking = missing.some((name) => given[name] === undefined);
        return {
          outcome: "kept",
          connection: slug,
          message: state.message,
          next: state.state === "sign-in" ? (lacking ? "values" : "sign-in") : null,
        };
      }
      const address = sameAddress(entry.url);
      const { failed } = await removeCopies(
        places,
        (copy) => copy.url !== null && sameAddress(copy.url) === address,
      );
      return failed.length === 0
        ? { outcome: "moved", connection: slug, message: null, next: null }
        : { outcome: "kept", connection: slug, message: failed.join(" "), next: null };
    },

    async mcpRemoveCopies({
      connection,
      places,
    }: {
      connection: string;
      places: { hostId: string; key: string }[];
    }) {
      const state = await test(connection);
      if (state.state !== "ok")
        throw refuse(
          state.state === "sign-in"
            ? "Sign in to bb's copy first. Without it, no working copy would be left."
            : `bb's copy does not answer, so the other one stays. ${state.message ?? ""}`.trim(),
        );
      return removeCopies(places, (copy) => copy.existing === connection);
    },
  };
}
