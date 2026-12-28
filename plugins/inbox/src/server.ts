import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const message = z.object({ sender: z.string(), body: z.string(), time: z.number() });
type Message = z.infer<typeof message>;
export type Item = Message & { id: string; place: string; title: string; target: string };
export const contract = defineRpcContract({
  openAskIds: { input: z.object({ captainId: z.string() }), output: z.array(z.string()) },
  pending: {
    input: z.object({ threadId: z.string(), revision: z.number() }),
    output: message.pick({ time: true, body: true }).nullable(),
  },
  history: { input: z.object({ threadId: z.string() }), output: message.array() },
});

function agents(bb: BbPluginApi) {
  async function pendingMessages(threadId: string, signal?: AbortSignal) {
    const pending = await bb.sdk.threads.interactions.list({ threadId, signal });
    return pending.map(({ payload: p, createdAt }) => {
      let body: string;
      if ("questions" in p) body = p.questions.map((q) => q.prompt).join("\n");
      else if ("subject" in p)
        body = p.subject.kind === "plan" ? p.subject.plan : (p.reason ?? "Approval requested");
      else body = p.title;
      return { sender: "Agent", body: body.slice(0, 8000), time: createdAt };
    });
  }
  const active = new Map<string, Promise<{ time: number; body: string } | null>>();
  return {
    pending(threadId: string, revision: number) {
      const key = threadId + ":" + revision;
      const current = active.get(key);
      if (current) return current;
      const read = pendingMessages(threadId, AbortSignal.timeout(15000))
        .then((messages) => {
          const last = messages.at(-1);
          return last ? { time: last.time, body: last.body.slice(0, 96) } : null;
        })
        .finally(() => active.delete(key));
      active.set(key, read);
      return read;
    },
    async history(threadId: string) {
      const events = await bb.sdk.threads.events.list({
        threadId,
        limit: 60,
        order: "desc",
        types: ["client/turn/requested", "item/completed"],
      });
      const history: Message[] = [];
      for (const e of events.reverse()) {
        const result = z
          .object({ item: z.object({ type: z.literal("agentMessage"), text: z.string() }) })
          .safeParse(e.data);
        const request = z
          .object({ input: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
          .safeParse(e.data);
        const body =
          result.data?.item.text ??
          request.data?.input
            .filter((i) => i.type === "text")
            .map((i) => i.text)
            .join("\n");
        if (body)
          history.push({
            sender: result.success ? "Agent" : "You",
            body: body.slice(0, 8000),
            time: e.createdAt,
          });
      }
      return [...history, ...(await pendingMessages(threadId))];
    },
  };
}

export default function plugin(bb: BbPluginApi) {
  const { pending, history } = agents(bb);
  bb.rpc.register(contract, {
    async openAskIds(input) {
      const { items } = await bb.sdk.plugins.callRpc({
        pluginId: "captain",
        method: "asks",
        input,
        signal: AbortSignal.timeout(10000),
        outputSchema: z.object({
          items: z.array(
            z.union([
              z.object({ kind: z.literal("ask"), id: z.string(), answer: z.string().nullable() }),
              z.object({ kind: z.literal("health") }),
            ]),
          ),
        }),
      });
      return items.flatMap((item) =>
        item.kind === "ask" && item.answer === null ? [item.id] : [],
      );
    },
    pending: ({ threadId, revision }) => pending(threadId, revision),
    history: ({ threadId }) => history(threadId),
  });
}
