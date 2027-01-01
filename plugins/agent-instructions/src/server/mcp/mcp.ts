import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import type { McpServer, MoveResult, SignInStart } from "../../contract/mcp.ts";
import { displayAddress, displayCommand, sameAddress } from "../../core/mcp-address.ts";
import { isNotFound } from "../../core/not-found.ts";
import { attempt, CallFailed, conflict, messageOf, PluginApi } from "../plugin-api.ts";
import { describeCopy, McpCopies, type Copy, type CopyPlace } from "./copies.ts";
import { connectionSchema, McpGateway, probeSchema, toHealth, type Connection } from "./gateway.ts";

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

const toolsSchema = z.looseObject({
  tools: z.array(
    z.looseObject({
      tool: z.string(),
      title: z.string().nullable(),
      description: z.string().nullable(),
      enabled: z.boolean(),
    }),
  ),
  failed: z.array(z.looseObject({ error: z.string() })),
});

const signInSchema = z.union([
  z.looseObject({ status: z.literal("open"), authorizationUrl: z.string() }),
  z.looseObject({ status: z.literal("signed_in") }),
  z.looseObject({ status: z.enum(["needs_client", "choose_server"]), message: z.string() }),
]);

const appliedSchema = z.looseObject({
  added: z.array(z.looseObject({ connection: connectionSchema, needsValues: z.array(z.string()) })),
  skipped: z.array(z.looseObject({ reason: z.string() })),
});

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const gateway = yield* McpGateway;
  const copies = yield* McpCopies;
  const { call, check, changed } = gateway;

  /** A scan names bb's copy by its slug. Everything else here goes by its id. */
  const find = Effect.fnUntraced(function* (by: { id: string } | { slug: string }) {
    const found = (yield* gateway.connections).find((entry) =>
      "id" in by ? entry.id === by.id : entry.slug === by.slug,
    );
    return found ?? (yield* conflict("This server is no longer in bb."));
  });

  /** Has bb take a server from an agent's settings. Says why when bb does not. */
  const importCopy = Effect.fnUntraced(function* (place: CopyPlace, copy: Copy & { url: string }) {
    if (copy.existing !== null) {
      const { id } = yield* find({ slug: copy.existing });
      return { connection: id, needsValues: copy.needsValues };
    }
    if (copy.source === "cursor") {
      const added = yield* call(
        "connections.add",
        { name: copy.name, url: copy.url },
        z.looseObject({ connection: connectionSchema }),
      );
      return { connection: added.connection.id, needsValues: copy.needsValues };
    }
    const { added, skipped } = yield* call(
      "imports.apply",
      { hostId: place.hostId, keys: [place.key] },
      appliedSchema,
    );
    return added[0] === undefined
      ? { connection: null, refused: skipped[0]?.reason ?? "bb did not take this server." }
      : { connection: added[0].connection.id, needsValues: added[0].needsValues };
  });

  return {
    mcpServers: gateway.connections.pipe(
      Effect.map((connections) => ({ unavailable: null, servers: connections.map(toServer) })),
      Effect.catch((error) =>
        Effect.as(Effect.logWarning(`mcp: could not read bb's connections: ${messageOf(error)}`), {
          unavailable:
            error instanceof CallFailed && isNotFound(error.cause)
              ? "bb's MCP connections are turned off. Turn on the MCP connections experiment in bb's settings."
              : "bb's MCP connections did not answer.",
          servers: [],
        }),
      ),
    ),

    mcpMachines: Effect.map(
      attempt(() => bb.sdk.hosts.list()),
      (hosts) =>
        hosts.map(({ id, name, status }) => ({ id, name, connected: status === "connected" })),
    ),

    mcpHealth: ({ connection }: { connection: string }) => check(connection),

    mcpTools: Effect.fnUntraced(function* ({ connection }: { connection: string }) {
      const { tools, failed } = yield* call("tools.list", { connection }, toolsSchema);
      if (tools.length === 0 && failed[0] !== undefined) return yield* conflict(failed[0].error);
      return {
        tools: tools.map(({ tool, title, description, enabled }) => ({
          name: tool,
          title,
          description,
          enabled,
        })),
      };
    }),

    mcpScan: Effect.fnUntraced(function* ({
      hostId,
      fresh,
    }: {
      hostId: string;
      fresh?: boolean | undefined;
    }) {
      const { found, unreadable } = yield* copies.scan(hostId, fresh);
      return { hostId, found: found.map((copy) => describeCopy(hostId, copy)), unreadable };
    }),

    mcpAdd: Effect.fnUntraced(function* ({
      name,
      url,
      token,
    }: {
      name: string;
      url: string;
      token?: string | undefined;
    }) {
      const headers = token === undefined ? {} : { headers: { Authorization: `Bearer ${token}` } };
      const { connection, probe } = yield* call(
        "connections.add",
        { name, url, ...headers },
        z.looseObject({ connection: connectionSchema, probe: probeSchema }),
      );
      yield* copies.forgetAll;
      yield* changed(connection.id);
      return { connection: connection.id, health: toHealth(probe) };
    }),

    mcpSetEnabled: Effect.fnUntraced(function* ({
      connection,
      enabled,
    }: {
      connection: string;
      enabled: boolean;
    }) {
      yield* call("connections.update", { connection, update: { enabled } }, z.unknown());
      yield* changed(connection);
      return null;
    }),

    mcpSetTool: (input: { connection: string; tool: string; enabled: boolean }) =>
      Effect.as(call("tools.setEnabled", input, z.unknown()), null),

    mcpRemove: Effect.fnUntraced(function* ({ connection }: { connection: string }) {
      yield* call("connections.remove", { connection }, z.unknown());
      yield* copies.forgetAll;
      // Naming it would have every window check a server that is gone.
      yield* changed(null);
      return null;
    }),

    mcpSignIn: Effect.fnUntraced(function* ({
      connection,
      origin,
    }: {
      connection: string;
      origin?: string | undefined;
    }) {
      const begun = yield* call(
        "connections.signIn",
        { connection, ...(origin === undefined ? {} : { origin }) },
        signInSchema,
      );
      // The page waits for an "ok" from here on. One from before must not end that wait.
      yield* gateway.forgetCheck(connection);
      if (begun.status === "open")
        return { status: "open", url: begun.authorizationUrl } satisfies SignInStart;
      if (begun.status !== "signed_in")
        return { status: "settings", message: begun.message } satisfies SignInStart;
      yield* changed(connection);
      return { status: "signed-in" } satisfies SignInStart;
    }),

    mcpSignOut: Effect.fnUntraced(function* ({ connection }: { connection: string }) {
      yield* call("connections.signOut", { connection }, z.unknown());
      yield* changed(connection);
      return null;
    }),

    /** Moves one server into bb, then removes the agents' copies of it once bb's answers. */
    mcpMove: Effect.fnUntraced(function* ({
      places,
      values = {},
    }: {
      places: CopyPlace[];
      values?: Record<string, string> | undefined;
    }): Effect.fn.Return<MoveResult, unknown> {
      const first = places[0]!;
      const copy = yield* copies.find(first);
      if (copy === undefined || copy.url === null || copy.reason !== null)
        return yield* conflict(
          copy?.reason ?? "This server changed or is gone from the agent's settings.",
        );
      const { url } = copy;
      const imported = yield* importCopy(first, { ...copy, url });
      if (imported.connection === null)
        return { outcome: "failed", connection: null, message: imported.refused, next: null };
      const { connection, needsValues } = imported;
      const given = Object.fromEntries(
        Object.entries(values).filter(([name]) => needsValues.includes(name)),
      );
      if (Object.keys(given).length > 0)
        yield* call("connections.setHeaderValues", { connection, values: given }, z.unknown());
      yield* copies.forget(first.hostId);
      yield* changed(connection);
      const { state, message } = yield* check(connection);
      // bb's copy must answer before the one that works today goes away.
      if (state !== "ok") {
        const lacking = needsValues.some((name) => given[name] === undefined);
        const next = state === "sign-in" ? (lacking ? "values" : "sign-in") : null;
        return { outcome: "kept", connection, message, next };
      }
      const address = sameAddress(url);
      const { failed } = yield* copies.removeAll(
        places,
        (other) =>
          other.reason === null && other.url !== null && sameAddress(other.url) === address,
      );
      return failed.length === 0
        ? { outcome: "moved", connection, message: null, next: null }
        : { outcome: "kept", connection, message: failed.join(" "), next: null };
    }),

    mcpRemoveCopies: Effect.fnUntraced(function* ({
      connection,
      places,
    }: {
      connection: string;
      places: CopyPlace[];
    }) {
      const { slug } = yield* find({ id: connection });
      const { state, message } = yield* check(connection);
      if (state === "sign-in")
        return yield* conflict(
          "Sign in to bb's copy first. Without it, no working copy would be left.",
        );
      if (state === "approval")
        return yield* conflict(
          "Approve bb's copy first. Without it, no working copy would be left.",
        );
      if (state !== "ok")
        return yield* conflict(
          `bb's copy does not answer, so the other one stays. ${message ?? ""}`.trim(),
        );
      return yield* copies.removeAll(places, (copy) => copy.existing === slug);
    }),
  };
});

/** What the MCP page does: bb's own connections, and the agents' copies moving into them. */
export class Mcp extends Context.Service<Mcp, Effect.Success<typeof make>>()(
  "agent-instructions/server/Mcp",
) {
  static readonly layer = Layer.effect(Mcp, make);
}
