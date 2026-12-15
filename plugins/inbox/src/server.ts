import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const message = z.object({ sender: z.string(), body: z.string(), time: z.number() });
const item = z.object({
  id: z.string(),
  place: z.string(),
  title: z.string(),
  target: z.string(),
  ...message.shape,
});
export type Item = z.infer<typeof item>;
type Message = z.infer<typeof message>;
interface Source {
  list(): Promise<Item[]>;
  history(target: string): Promise<Message[]>;
}
const source = z.enum(["Agents", "GitHub"]);
export const contract = defineRpcContract({
  list: { input: z.object({ source }), output: item.array() },
  history: { input: z.object({ source, target: z.string() }), output: message.array() },
});

function agents(bb: BbPluginApi): Source {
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
  return {
    async history(threadId) {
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
    async list() {
      const items: Item[] = [];
      const signal = AbortSignal.timeout(15000);
      for (let offset = 0; ; offset += 100) {
        const page = await bb.sdk.threads.list({ limit: 100, offset, archived: false, signal });
        const waiting = page.filter((t) => t.hasPendingInteraction);
        for (let i = 0; i < waiting.length; i += 6) {
          const batch = waiting.slice(i, i + 6);
          const messages = await Promise.all(batch.map((t) => pendingMessages(t.id, signal)));
          for (const [j, t] of batch.entries()) {
            const last = messages[j]?.at(-1);
            if (last)
              items.push({
                ...last,
                id: t.id + ":" + last.time,
                target: t.id,
                sender: t.providerId,
                place: t.environmentName ?? "bb",
                title: t.title ?? t.titleFallback ?? "Untitled thread",
              });
          }
        }
        if (page.length < 100) return items;
      }
    },
  };
}

// gh supplies its own signed-in account. Only fixed GET routes are supported.
async function read(path: string) {
  const { stdout } = await promisify(execFile)(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "-H",
      "Accept: application/vnd.github.text+json",
      path,
    ],
    { timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as unknown;
}
const notification = z.object({
  id: z.string(),
  updated_at: z.string(),
  reason: z.string(),
  repository: z.object({ full_name: z.string() }),
  subject: z.object({ title: z.string(), url: z.string().nullable(), type: z.string() }),
});
// A bounded read-only GraphQL batch avoids one request per notification.
// Keep the notification reason if the account cannot read issue content.
async function previews(items: Item[]) {
  const fields = items.slice(0, 50).flatMap((item, i) => {
    const m = item.target.match(
      /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues)\/(\d+)$/,
    );
    if (!m) return [];
    const kind = m[3] === "pull" ? "pullRequest" : "issue";
    return [
      "r" +
        i +
        ':repository(owner:"' +
        m[1] +
        '",name:"' +
        m[2] +
        '"){entry:' +
        kind +
        "(number:" +
        m[4] +
        "){author{login} bodyText comments(last:1){nodes{author{login} bodyText}}}}",
    ];
  });
  if (!fields.length) return;
  const { stdout } = await promisify(execFile)(
    "gh",
    ["api", "--hostname", "github.com", "graphql", "-f", "query=query {" + fields.join(" ") + "}"],
    { timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
  );
  const post = z.object({
    author: z.object({ login: z.string() }).nullable(),
    bodyText: z.string(),
  });
  const { data } = z
    .object({
      data: z.record(
        z.string(),
        z
          .object({
            entry: post.extend({ comments: z.object({ nodes: post.array() }) }).nullable(),
          })
          .nullable(),
      ),
    })
    .parse(JSON.parse(stdout));
  items.forEach((item, i) => {
    const entry = data["r" + i]?.entry;
    const latest = entry?.comments.nodes[0] ?? entry;
    if (latest?.author) item.sender = latest.author.login;
    if (latest?.bodyText) item.body = latest.bodyText.slice(0, 300);
  });
}
export function github(get = read): Source {
  return {
    async list() {
      const items: Item[] = [];
      for (let page = 1; page <= 10; page++) {
        const rows = notification
          .array()
          .parse(await get("/notifications?per_page=100&page=" + page));
        for (const n of rows) {
          const repo = n.repository.full_name;
          const match = n.subject.url?.match(/\/(issues|pulls)\/(\d+)$/);
          const path = match
            ? "/" + (match[1] === "pulls" ? "pull" : "issues") + "/" + match[2]
            : "";
          items.push({
            id: n.id + ":" + n.updated_at,
            target: "https://github.com/" + repo + path,
            place: repo + (match ? " #" + match[2] : ""),
            time: Date.parse(n.updated_at),
            title: n.subject.title,
            sender: repo.split("/")[0] ?? "GitHub",
            body: n.reason.replaceAll("_", " "),
          });
        }
        if (rows.length < 100) break;
      }
      if (get === read) await previews(items).catch(() => undefined);
      return items;
    },
    async history(target) {
      const match = target.match(
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)$/,
      );
      if (!match) return [];
      const path = "/repos/" + match[1] + "/issues/" + match[2];
      const schema = z.object({
        user: z.object({ login: z.string() }).nullable(),
        body_text: z.string().nullable(),
        created_at: z.string(),
      });
      const [first, comments] = await Promise.all([
        get(path),
        get(path + "/comments?per_page=100"),
      ]);
      return [schema.parse(first), ...schema.array().parse(comments)].map((m) => ({
        sender: m.user?.login ?? "GitHub",
        body: m.body_text?.slice(0, 8000) ?? "",
        time: Date.parse(m.created_at),
      }));
    },
  };
}

export default function plugin(bb: BbPluginApi) {
  const sources = { Agents: agents(bb), GitHub: github() };
  bb.rpc.register(contract, {
    list: ({ source }) => sources[source].list(),
    history: ({ source, target }) => sources[source].history(target),
  });
}
