import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { limit } from "./queue";
const message = z.object({ sender: z.string(), body: z.string(), time: z.number() });
const item = z.object({
  id: z.string(),
  place: z.string(),
  title: z.string(),
  trigger: z.string().optional(),
  target: z.string(),
  ...message.shape,
});
export type Item = z.infer<typeof item>;
type Message = z.infer<typeof message>;
interface Source {
  list(): Promise<Item[]>;
  history(target: string, trigger?: string, onPartial?: () => void): Promise<Message[]>;
}
const source = z.enum(["Agents", "GitHub"]);
export const contract = defineRpcContract({
  openAskIds: { input: z.object({ captainId: z.string() }), output: z.array(z.string()) },
  list: {
    input: z.object({ source: z.literal("GitHub") }),
    output: item.array(),
  },
  pending: {
    input: z.object({ threadId: z.string(), revision: z.number() }),
    output: message.pick({ time: true, body: true }).nullable(),
  },
  previews: {
    input: z.object({ targets: z.string().array().max(50) }),
    output: z.array(z.object({ target: z.string(), body: z.string(), sender: z.string() })),
  },
  release: { input: z.object({ target: z.string() }), output: z.string() },
  history: {
    input: z.object({ source, target: z.string(), trigger: z.string().optional() }),
    output: z.object({ messages: message.array(), partial: z.boolean() }),
  },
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

// gh supplies its own signed-in account. Only fixed GET routes are supported.
const gh = limit(4);
async function read(path: string): Promise<unknown> {
  const paged = path.includes("per_page=100") && !path.startsWith("/notifications");
  const load = async (url: string) =>
    gh(async () => {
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
          ...(paged ? ["--include"] : []),
          url,
        ],
        { timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      );
      return stdout;
    });
  const raw = await load(path);
  if (!paged) return JSON.parse(raw);
  return latestPage(load, path, raw);
}
export async function latestPage(
  load: (url: string) => Promise<string>,
  path: string,
  raw: string,
) {
  // GitHub orders these endpoints oldest first. Follow the last page number
  // on the same fixed route, including the preceding page for a short tail.
  function page(response: string) {
    const split = response.match(/\r?\n\r?\n/);
    if (!split) throw new Error("Missing response headers");
    const headers = response.slice(0, split.index);
    const last = Number(headers.match(/[?&]page=(\d+)[^>]*>;\s*rel="last"/i)?.[1] ?? 1);
    return {
      last,
      items: z.array(z.unknown()).parse(JSON.parse(response.slice(split.index! + split[0].length))),
    };
  }
  const first = page(raw);
  if (first.last === 1) return first.items;
  const at = async (n: number) => page(await load(path + "&page=" + n)).items;
  const tail = await at(first.last);
  const before = first.last === 2 ? first.items : await at(first.last - 1);
  return [...before, ...tail].slice(-100);
}
const notification = z.object({
  id: z.string(),
  updated_at: z.string(),
  reason: z.string(),
  repository: z.object({ full_name: z.string() }),
  subject: z.object({
    title: z.string(),
    latest_comment_url: z.string().nullable().optional(),
    url: z.string().nullable(),
    type: z.string(),
  }),
});
// A bounded read-only GraphQL batch avoids one request per notification.
// Keep the notification reason if the account cannot read issue content.
async function previews(targets: string[]) {
  const items = targets.map((target) => ({ target, body: "", sender: "" }));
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
  if (!fields.length) return [];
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
  return items;
}
const post = z.object({
  user: z.object({ login: z.string() }).nullable(),
  body_text: z.string().nullish(),
  body: z.string().nullish(),
  created_at: z.string().optional(),
  submitted_at: z.string().nullable().optional(),
  state: z.string().optional(),
  path: z.string().optional(),
  id: z.number().optional(),
});
function toMessage(m: z.infer<typeof post>): Message {
  const heading = m.path ?? m.state?.replaceAll("_", " ");
  return {
    sender: m.user?.login ?? "GitHub",
    time: Date.parse(m.submitted_at ?? m.created_at ?? ""),
    body: [heading, m.body_text ?? m.body].filter(Boolean).join("\n").slice(0, 8000),
  };
}
export async function resolveRelease(target: string, get = read) {
  const match = target.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/(\d+)$/);
  if (!match) throw new Error("Invalid release");
  const release = await get("/repos/" + match[1] + "/releases/" + match[2]);
  const url = z.object({ html_url: z.string() }).parse(release).html_url;
  if (!url.startsWith("https://github.com/" + match[1] + "/releases/"))
    throw new Error("Invalid release URL");
  return url;
}
function mergeDiscussion(
  results: PromiseSettledResult<Message[]>[],
  extra: PromiseSettledResult<Message | null>,
) {
  const pages = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const messages = pages
    .flat()
    .filter((m) => Number.isFinite(m.time))
    .sort((a, b) => a.time - b.time)
    .slice(-100);
  if (extra.status === "fulfilled" && extra.value) {
    const m = extra.value;
    if (
      Number.isFinite(m.time) &&
      !messages.some((x) => x.time === m.time && x.sender === m.sender && x.body === m.body)
    )
      messages.push(m);
  }
  messages.sort((a, b) => a.time - b.time);
  return messages;
}

export function github(get = read): Source {
  function toItem(n: z.infer<typeof notification>): Item {
    const repo = n.repository.full_name;
    const match = n.subject.url?.match(/\/(issues|pulls)\/(\d+)$/);
    const path = match ? "/" + (match[1] === "pulls" ? "pull" : "issues") + "/" + match[2] : "";
    const trigger = n.subject.latest_comment_url?.match(
      /\/(issues\/comments|pulls\/comments|pulls\/\d+\/reviews)\/\d+$/,
    )?.[0];
    const other = n.subject.url?.match(
      /\/(releases|commits|discussions|actions\/runs)\/([a-zA-Z0-9]+)$/,
    );
    let target = "https://github.com/" + repo + path;
    if (other) {
      const route = other[1] === "commits" ? "commit" : other[1];
      target += "/" + route + "/" + other[2];
    }
    return {
      ...(trigger ? { trigger } : {}),
      id: n.id + ":" + n.updated_at,
      target,
      place: repo + (match ? " #" + match[2] : ""),
      time: Date.parse(n.updated_at),
      title: n.subject.title,
      sender: repo.split("/")[0] ?? "GitHub",
      body: n.reason.replaceAll("_", " "),
    };
  }

  return {
    async list() {
      const items: Item[] = [];
      for (let page = 1; page <= 10; page++) {
        const rows = notification
          .array()
          .parse(await get("/notifications?per_page=100&page=" + page));
        items.push(...rows.map(toItem));
        if (rows.length < 100) break;
      }
      return items;
    },
    async history(target, trigger, onPartial) {
      const match = target.match(
        /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)$/,
      );
      if (!match) return [];
      const repo = "/repos/" + match[1],
        issue = repo + "/issues/" + match[3],
        pull = repo + "/pulls/" + match[3];
      const paths = [issue + "/comments?per_page=100"];
      if (match[2] === "pull")
        paths.push(pull + "/reviews?per_page=100", pull + "/comments?per_page=100");
      const validTrigger =
        trigger &&
        /^\/(?:issues\/comments|pulls\/comments|pulls\/\d+\/reviews)\/\d+$/.test(trigger);
      const [first, extra, ...results] = await Promise.allSettled([
        get(issue).then((data) => toMessage(post.parse(data))),
        validTrigger
          ? get(repo + trigger).then((data) => toMessage(post.parse(data)))
          : Promise.resolve(null),
        ...paths.map(async (path) =>
          post
            .array()
            .parse(await get(path))
            .map(toMessage),
        ),
      ] as const);
      if ([first, extra, ...results].some((result) => result.status === "rejected")) onPartial?.();
      const messages = mergeDiscussion(results, extra);
      if (first.status === "fulfilled") messages.unshift(first.value);
      else if (!messages.length) throw first.reason;
      return messages;
    },
  };
}

export default function plugin(bb: BbPluginApi) {
  const sources = { Agents: agents(bb), GitHub: github() };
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
    list: () => sources.GitHub.list(),
    pending: ({ threadId, revision }) => sources.Agents.pending(threadId, revision),
    previews: ({ targets }) => previews(targets),
    release: ({ target }) => resolveRelease(target),
    async history({ source, target, trigger }) {
      let partial = false;
      const messages = await sources[source].history(target, trigger, () => {
        partial = true;
      });
      return { messages, partial };
    },
  });
}
