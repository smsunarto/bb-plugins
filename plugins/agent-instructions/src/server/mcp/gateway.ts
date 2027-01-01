import { Cache, Context, Effect, Layer } from "effect";
import { z } from "zod";
import type { McpHealth } from "../../contract/mcp.ts";
import { GATEWAY } from "../../core/gateway.ts";
import { attempt, PluginApi, within } from "../plugin-api.ts";

const CALL_TIMEOUT = "30 seconds";

export const connectionSchema = z.looseObject({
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
export type Connection = z.infer<typeof connectionSchema>;

export const probeSchema = z.union([
  z.looseObject({ ok: z.literal(true) }),
  z.looseObject({ ok: z.literal(false), reason: z.string(), error: z.string() }),
]);

const REFUSALS: Record<string, McpHealth["state"]> = {
  needs_sign_in: "sign-in",
  needs_approval: "approval",
};
export const toHealth = (probe: z.infer<typeof probeSchema>): McpHealth =>
  probe.ok
    ? { state: "ok", message: null }
    : { state: REFUSALS[probe.reason] ?? "unreachable", message: probe.error };

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;

  const call = <T>(method: string, input: unknown, outputSchema: z.ZodType<T>) =>
    attempt((signal) =>
      bb.sdk.plugins.callRpc({
        pluginId: GATEWAY,
        method,
        input: input as never,
        outputSchema,
        signal,
      }),
    ).pipe(within(CALL_TIMEOUT, "bb's MCP gateway"));

  // No answer outlives its call: bb's settings change them unseen.
  const checks = yield* Cache.makeWith(
    (connection: string) =>
      Effect.map(call("connections.test", { connection }, probeSchema), toHealth),
    { capacity: Number.POSITIVE_INFINITY, timeToLive: () => 0 },
  );

  /** Has the next reader check again. A check under way still answers those who asked for it. */
  const forgetCheck = (connection: string) => Cache.invalidate(checks, connection);

  return {
    call,
    connections: Effect.map(
      call("connections.list", null, z.looseObject({ connections: z.array(connectionSchema) })),
      ({ connections }) => connections,
    ),
    /** Whether bb reaches a connection. Checks asked for at once share one call. */
    check: (connection: string) => Cache.get(checks, connection),
    forgetCheck,
    /** Tells every window what changed: one connection, or with null only which ones there are. */
    changed: Effect.fnUntraced(function* (connection: string | null) {
      if (connection !== null) yield* forgetCheck(connection);
      bb.realtime.publish("mcpChanged", connection);
    }),
  };
});

/**
 * bb's MCP connections, reached through the built-in gateway plugin's own RPC. Header values pass
 * through to it and are never returned, logged, or stored here.
 */
export class McpGateway extends Context.Service<McpGateway, Effect.Success<typeof make>>()(
  "agent-instructions/server/McpGateway",
) {
  static readonly layer = Layer.effect(McpGateway, make);
}
