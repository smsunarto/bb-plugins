import { Cache, Context, Effect, Exit, Layer } from "effect";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import type { LocalServer } from "../../contract/mcp.ts";
import { displayAddress, isWebAddress, sameAddress } from "../../core/mcp-address.ts";
import { removeServer, SettingsEditError, type SettingsSource } from "../../core/mcp-settings.ts";
import { isNotFound } from "../../core/not-found.ts";
import { attempt, messageOf, PluginApi } from "../plugin-api.ts";
import { McpGateway, type Connection } from "./gateway.ts";

const REMEMBERED_FOR = "1 minute";
const EDIT_TRIES = 3;

/** A server one agent's settings file defines. `key` names it in that file. */
export type Copy = {
  key: string;
  name: string;
  url: string | null;
  /** Null for a format this module can't edit. */
  source: SettingsSource | null;
  agent: string;
  path: string;
  needsValues: string[];
  /** Why bb can't take it, or null. */
  reason: string | null;
  /** The slug of the connection bb has to the same server, or null. */
  existing: string | null;
};
export type CopyPlace = { hostId: string; key: string };
type Scan = { found: Copy[]; unreadable: { path: string; error: string }[] };

const scanSchema = z.looseObject({
  found: z.array(
    z.looseObject({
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
    }),
  ),
  unreadable: z.array(z.object({ path: z.string(), error: z.string() })),
});
type Scanned = z.infer<typeof scanSchema>["found"][number];

const cursorSchema = z.looseObject({
  mcpServers: z
    .record(
      z.string(),
      z.looseObject({
        url: z.string().optional(),
        command: z.unknown().optional(),
        headers: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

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
const LOCAL_COMMAND = "Can't be moved: runs a local command";

/** bb's words for the same problem in the settings it reads itself. */
const NO_ADDRESS = "Not a complete HTTP or HTTPS address.";

/** What bb says of a server it has and could otherwise take. `existing` says that here. */
const HAS_IT = "Already connected.";

/** The path rules of the machine `path` is on, which may not be this one's. */
const pathsOf = (path: string) =>
  win32.isAbsolute(path) && !posix.isAbsolute(path) ? win32 : posix;

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");

function toCopy(scanned: Scanned): Copy {
  const { key, name, transport, url, source, agent, path, needsValues, existing } = scanned;
  const reason = existing !== null && scanned.reason === HAS_IT ? null : scanned.reason;
  return {
    key,
    name,
    url,
    source: SOURCES[source]?.source ?? null,
    agent,
    path,
    needsValues,
    reason: transport === "stdio" ? LOCAL_COMMAND : reason,
    existing,
  };
}

/** The servers in Cursor's settings file, or null when it is not one. */
function parseCursor(
  content: string,
  { hostId, path }: { hostId: string; path: string },
  connections: readonly Connection[],
): Copy[] | null {
  let servers: NonNullable<z.infer<typeof cursorSchema>["mcpServers"]>;
  try {
    servers = cursorSchema.parse(JSON.parse(content)).mcpServers ?? {};
  } catch {
    return null;
  }
  return Object.entries(servers).map(([name, { url: written = "", command, headers }]) => {
    const local = command !== undefined || written === "";
    const url = !local && isWebAddress(written) ? written : null;
    const same =
      url === null ? undefined : connections.find((c) => sameAddress(c.url) === sameAddress(url));
    return {
      key: `cursor_${digest(JSON.stringify([hostId, path, name, written]))}`,
      name,
      url,
      source: "cursor",
      agent: "Cursor",
      path,
      needsValues: Object.keys(headers ?? {}),
      reason: local ? LOCAL_COMMAND : url === null ? NO_ADDRESS : null,
      existing: same?.slug ?? null,
    };
  });
}

export const describeCopy = (hostId: string, copy: Copy): LocalServer => ({
  hostId,
  key: copy.key,
  name: copy.name,
  agent: Object.values(SOURCES).find(({ source }) => source === copy.source)?.agent ?? copy.agent,
  agentName: copy.agent,
  path: copy.path,
  address: copy.url === null ? null : displayAddress(copy.url),
  serverKey: copy.url === null ? null : digest(sameAddress(copy.url)).slice(0, 22),
  needsValues: copy.needsValues,
  reason: copy.reason,
  connection: copy.existing,
});

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const gateway = yield* McpGateway;

  /** Cursor's settings, which bb's own scan does not read. */
  const scanCursor = Effect.fnUntraced(function* (hostId: string) {
    const connections = yield* gateway.connections;
    const { directory: home } = yield* attempt((signal) =>
      bb.sdk.hosts.directory({ hostId, signal }),
    );
    const path = pathsOf(home).join(home, ".cursor", "mcp.json");
    const unreadable = (error: string): Scan => ({ found: [], unreadable: [{ path, error }] });
    return yield* attempt((signal) =>
      bb.sdk.files.read({ hostId, path, rootPath: home, signal }),
    ).pipe(
      Effect.map((read): Scan => {
        if (read.contentEncoding !== "utf8") return unreadable("Could not read this file.");
        const found = parseCursor(read.content, { hostId, path }, connections);
        return found === null ? unreadable("Malformed configuration.") : { found, unreadable: [] };
      }),
      Effect.catch(({ cause }) =>
        Effect.succeed(
          isNotFound(cause)
            ? { found: [], unreadable: [] }
            : unreadable("Could not read this file."),
        ),
      ),
    );
  });

  const scanNow = Effect.fnUntraced(function* (hostId: string) {
    const [theirs, cursor] = yield* Effect.all(
      [gateway.call("imports.scan", { hostId, projectPath: null }, scanSchema), scanCursor(hostId)],
      { concurrency: "unbounded" },
    );
    return {
      found: [...theirs.found.map(toCopy), ...cursor.found],
      unreadable: [...theirs.unreadable, ...cursor.unreadable],
    } satisfies Scan;
  });

  const scans = yield* Cache.makeWith(scanNow, {
    capacity: Number.POSITIVE_INFINITY,
    // A failed scan is retried by the next reader instead of being remembered.
    timeToLive: (exit) => (Exit.isSuccess(exit) ? REMEMBERED_FOR : 0),
  });
  const forget = (hostId: string) => Cache.invalidate(scans, hostId);
  const scanFresh = (hostId: string) => Effect.andThen(forget(hostId), Cache.get(scans, hostId));

  const find = ({ hostId, key }: CopyPlace) =>
    Effect.map(scanFresh(hostId), ({ found }) => found.find((copy) => copy.key === key));

  /** Cuts one server out of the file that defines it, retrying when an agent rewrites the file. */
  const cut = Effect.fnUntraced(function* (hostId: string, copy: Copy) {
    const { source, path, name } = copy;
    if (source === null)
      return yield* Effect.fail(new SettingsEditError(`Remove ${name} by hand.`));
    const file = { hostId, path, rootPath: pathsOf(path).dirname(path) };
    for (let tries = 0; tries < EDIT_TRIES; tries++) {
      const read = yield* attempt(() => bb.sdk.files.read(file));
      if (read.contentEncoding !== "utf8")
        return yield* Effect.fail(new SettingsEditError(`${path} is not text.`));
      const { outcome } = yield* attempt(async () =>
        bb.sdk.files.write({
          ...file,
          content: removeServer(read.content, source, name),
          expectedSha256: read.sha256,
        }),
      );
      if (outcome === "written") return;
    }
    return yield* Effect.fail(
      new SettingsEditError(`${path} kept changing while bb edited it. Try again.`),
    );
  });

  /** Removes one copy. Returns whether there was one, or fails with why it stays. */
  const remove = Effect.fnUntraced(function* (place: CopyPlace, allowed: (copy: Copy) => boolean) {
    const copy = yield* find(place);
    if (copy === undefined) return false;
    if (!allowed(copy))
      return yield* Effect.fail(
        new SettingsEditError(
          `${copy.name} in ${copy.agent} changed. Look at it again before removing it.`,
        ),
      );
    yield* cut(place.hostId, copy);
    return true;
  });

  return {
    /** What the agents on a machine define, remembered for a minute unless `fresh`. */
    scan: (hostId: string, fresh = false) => (fresh ? scanFresh(hostId) : Cache.get(scans, hostId)),
    /** The copy at a place now, whatever an earlier scan said. */
    find,
    forget,
    forgetAll: Cache.invalidateAll(scans),

    /**
     * Removes each copy that is still there and `allowed`. `failed` says why the others stay; one
     * that was already gone is in neither count.
     */
    removeAll: Effect.fnUntraced(function* (
      places: readonly CopyPlace[],
      allowed: (copy: Copy) => boolean,
    ) {
      // One at a time: two copies can live in the same file.
      const outcomes = yield* Effect.forEach(places, (place) =>
        remove(place, allowed).pipe(
          Effect.map((removed) => ({ removed, error: null })),
          Effect.catch((error) => Effect.succeed({ removed: false, error: messageOf(error) })),
          Effect.ensuring(forget(place.hostId)),
        ),
      );
      yield* gateway.changed(null);
      return {
        removed: outcomes.filter(({ removed }) => removed).length,
        failed: outcomes.flatMap(({ error }) => (error === null ? [] : [error])),
      };
    }),
  };
});

/** The MCP servers the agents' own settings files define, on whichever machine has them. */
export class McpCopies extends Context.Service<McpCopies, Effect.Success<typeof make>>()(
  "agent-instructions/server/McpCopies",
) {
  static readonly layer = Layer.effect(McpCopies, make);
}
