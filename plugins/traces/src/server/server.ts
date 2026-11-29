import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { traceHostContract } from "../shared/host-contract.ts";
import { targetSchema } from "../shared/schema.ts";
import type { TracesContext } from "./lib/context.ts";
import { overview, overviewContract } from "./rpc/overview.ts";

type HostContract = typeof traceHostContract;
type HostMethod = keyof HostContract;

function withTarget<TShape extends z.ZodRawShape, TOutput extends z.ZodType>(entry: {
  input: z.ZodObject<TShape>;
  output: TOutput;
}) {
  return {
    input: entry.input.extend(targetSchema.shape).strict(),
    output: entry.output,
  };
}

export const contract = defineRpcContract({
  overview: overviewContract,
  status: withTarget(traceHostContract.status),
  scan: withTarget(traceHostContract.scan),
  configureSources: withTarget(traceHostContract.configureSources),
  sessions: withTarget(traceHostContract.sessions),
  events: withTarget(traceHostContract.events),
  event: withTarget(traceHostContract.event),
  raw: withTarget(traceHostContract.raw),
});

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const ctx: TracesContext = Object.freeze({ bb });
  const host = bb.hosts.experimental_client({ contract: traceHostContract });
  const forwardToHost =
    <M extends HostMethod>(method: M) =>
    ({ hostId, ...input }: z.output<(typeof contract)[M]["input"]>) =>
      host.call(method, input as z.input<HostContract[M]["input"]>, { hostId });

  bb.rpc.register(contract, {
    overview: (input) => overview(ctx, input),
    status: forwardToHost("status"),
    scan: forwardToHost("scan"),
    configureSources: forwardToHost("configureSources"),
    sessions: forwardToHost("sessions"),
    events: forwardToHost("events"),
    event: forwardToHost("event"),
    raw: forwardToHost("raw"),
  });
}
