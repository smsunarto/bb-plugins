import {
  defineRpcContract,
  type BbPluginApi,
  type ExperimentalPluginRpcHandlerContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { requirePluginCaller } from "../api/crew";
import {
  capabilities,
  optionalCapabilities,
  contract,
  failure,
  wireName,
  type Method,
} from "../shared/v2-contract";
import { Cache, feed } from "./cache";
import { Data, fail, MissingGrant } from "./data";
import { handlers, teams } from "./projection";

export function registerV2(bb: BbPluginApi) {
  let cache: Cache | undefined;
  function dispose() {
    cache?.dispose();
    cache = undefined;
  }
  bb.onDispose(dispose);
  const operations = Object.keys(contract) as Method[];
  // Parse inside invoke so malformed writes receive an explicit no_write envelope.
  const schemas = defineRpcContract(
    Object.fromEntries(
      operations.map((m) => [wireName(m), { input: z.unknown(), output: contract[m].output }]),
    ),
  );
  async function invoke(m: Method, raw: unknown, ctx: ExperimentalPluginRpcHandlerContext) {
    requirePluginCaller(ctx.experimental_caller, "use the Tasks API");
    const current = cache;
    if (!current)
      return m === "version"
        ? contract.version.output.parse({ ok: true, major: 1, minor: 0, capabilities: [] })
        : refusal("unavailable");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7900);
    const signal = AbortSignal.any([
      controller.signal,
      current.stop.signal,
      ctx.experimental_signal,
    ]);
    const d = new Data(bb, signal, undefined, current.invalidateVersion);
    const execute = async () => {
      const parsed = contract[m].input.safeParse(raw);
      if (!parsed.success) fail("invalid_input");
      if (m === "version" || !current.version.verified) {
        current.invalidateVersion();
        const version = current.version;
        if ((await d.call("dataVersion", {})) !== "1.1") fail("incompatible");
        version.verified = true;
      }
      if (m === "version") {
        const delegation = await d.delegateWorkspaces().catch(() => undefined);
        return {
          ok: true,
          major: 2,
          minor: 0,
          capabilities: delegation ? [...capabilities, ...optionalCapabilities] : [...capabilities],
        };
      }
      if (m === "listTeams") return teams(current, d, contract.listTeams.input.parse(raw));
      const input = parsed.data;
      if (
        !("teamId" in input) ||
        typeof input.teamId !== "string" ||
        typeof input.organizationId !== "string"
      )
        fail("invalid_input");
      const scope = { organizationId: input.organizationId, teamId: input.teamId };
      try {
        return await handlers(current, d, scope)[m](input as never);
      } catch (e) {
        const org = current.orgs.get(scope.organizationId);
        if (e instanceof MissingGrant) org?.checkMissingGrant(d);
        else if (failure.safeParse(e).data?.error.code === "unauthorized") org?.reset();
        throw e;
      }
    };
    try {
      const result = await Promise.race([
        execute(),
        new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        ),
      ]);
      return contract[m].output.parse(result);
    } catch (e) {
      if (d.submitted) return refusal("unknown_outcome", true);
      const error = failure.safeParse(e).data;
      if (m === "version" && error?.error.code !== "incompatible") return refusal("unavailable");
      return error ?? refusal(signal.aborted ? "timeout" : "invalid_response");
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
  bb.rpc.register(defineRpcContract({ linearDataChanged: { input: feed, output: z.null() } }), {
    linearDataChanged(input, ctx) {
      if (requirePluginCaller(ctx.experimental_caller, "publish Linear changes") !== "linear-agent")
        throw new Error("Only linear-agent can publish changes");
      cache?.notify(input);
      return null;
    },
  });
  return Object.assign(
    (linear: boolean) => {
      if (linear) cache ??= new Cache(bb);
      else dispose();
    },
    { current: () => cache },
  );
}
function refusal(code: z.infer<typeof failure>["error"]["code"], unknown = false) {
  return failure.parse({
    ok: false,
    error: {
      code,
      message: "Tasks: " + code,
      retryAfterMs: null,
      outcome: unknown ? "unknown" : "no_write",
    },
  });
}
