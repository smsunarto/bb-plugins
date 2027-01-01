/**
 * The task API other plugins call, Captain above all: a team's Linear issues,
 * their comments, files and linked bb threads, served from the cache where a
 * snapshot will do (cache.ts, projection.ts). Every failure is a value of the
 * contract (contract.ts), and says whether a write may still have happened.
 */
import {
  defineRpcContract,
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type ExperimentalPluginRpcHandlerContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { Cache } from "./cache.ts";
import {
  capabilities,
  contract,
  failure,
  optionalCapabilities,
  wireName,
  type Method,
} from "./contract.ts";
import { Data, fail, MissingGrant, type DataCall } from "./data.ts";
import { handlers, teams } from "./projection.ts";

/** Under the ten seconds callers wait, so they get this API's answer, not their own timeout. */
const DEADLINE_MS = 7900;

/** Registers the API and returns its cache, which the feed notifies and `bb linear issue` shares. */
export function registerIssues(bb: BbPluginApi, data: DataCall): Cache {
  const cache = new Cache({ bb, data });
  bb.onDispose(() => cache.dispose());
  const operations = Object.keys(contract) as Method[];
  // Parse inside invoke so malformed writes receive an explicit no_write envelope.
  const schemas = defineRpcContract(
    Object.fromEntries(
      operations.map((m) => [wireName(m), { input: z.unknown(), output: contract[m].output }]),
    ),
  );
  async function execute(m: Method, raw: unknown, d: Data) {
    const parsed = contract[m].input.safeParse(raw);
    if (!parsed.success) fail("invalid_input");
    if (m === "version") {
      const delegation = await d.delegateWorkspaces().catch(() => undefined);
      return {
        ok: true,
        major: 2,
        minor: 0,
        capabilities: delegation ? [...capabilities, ...optionalCapabilities] : [...capabilities],
      };
    }
    if (m === "listTeams") return teams(cache, d, contract.listTeams.input.parse(raw));
    const input = parsed.data;
    if (
      !("teamId" in input) ||
      typeof input.teamId !== "string" ||
      typeof input.organizationId !== "string"
    )
      fail("invalid_input");
    const scope = { organizationId: input.organizationId, teamId: input.teamId };
    try {
      return await handlers(cache, d, scope)[m](input as never);
    } catch (e) {
      const org = cache.orgs.get(scope.organizationId);
      if (e instanceof MissingGrant) org?.checkMissingGrant(d);
      else if (failure.safeParse(e).data?.error.code === "unauthorized") org?.reset();
      throw e;
    }
  }
  async function invoke(m: Method, raw: unknown, ctx: ExperimentalPluginRpcHandlerContext) {
    if (ctx.experimental_caller.kind !== "plugin")
      throw new experimental_PluginRpcRefusal({
        code: "forbidden",
        message:
          "plugin_caller_required: only a plugin can use the task API, through bb.sdk.plugins.callRpc",
      });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
    const signal = AbortSignal.any([controller.signal, cache.stop.signal, ctx.experimental_signal]);
    const d = new Data(cache.host, signal);
    try {
      const result = await Promise.race([
        execute(m, raw, d),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
      return contract[m].output.parse(result);
    } catch (e) {
      if (d.submitted) return refusal("unknown_outcome", true);
      return failure.safeParse(e).data ?? refusal(signal.aborted ? "timeout" : "invalid_response");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  bb.rpc.register(
    schemas,
    Object.fromEntries(
      operations.map((m) => [
        wireName(m),
        (input: unknown, ctx: ExperimentalPluginRpcHandlerContext) => invoke(m, input, ctx),
      ]),
    ),
  );
  return cache;
}
function refusal(code: z.infer<typeof failure>["error"]["code"], unknown = false) {
  return failure.parse({
    ok: false,
    error: {
      code,
      message: "Linear: " + code,
      retryAfterMs: null,
      outcome: unknown ? "unknown" : "no_write",
    },
  });
}
