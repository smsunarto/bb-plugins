// The worker understands a small set of fixture resources. Build the reads
// ourselves. Never run a requested shell command or replay a grading script.
import { z } from "zod";
import { channel } from "./commands.ts";
import { PR, REPO, type Session, type Call } from "./world.ts";

const report = z.object({ attachments: z.array(z.object({ id: z.string() })) });
const task = z.object({ pullRequests: z.array(z.object({ url: z.string() })) });
const thread = z.object({ environment: z.object({ id: z.string(), path: z.string() }) });
const taskKeys = (text: string) => [...new Set(text.match(/\bBBP-\d+\b/gu) ?? [])];
// A hyphen-delimited segment in a report UUID is not an approval ID.
const askId = /(?<![\w-])a\d+(?![\w-])/u;
const mentionsReport = /report show|\breport\b|\btoken\b|\battachment/iu;
const mentionsPr = /\b(?:pr|gh pr|ci|mergeability)\b|pull request/iu;
const wantsCheck =
  /bun test drafts|\b(?:run|execute|repeat|rerun|perform)\b[^.\n]{0,65}\b(?:tests?|test suite|brief checks|checks from the brief)\b/iu;

type Read = (...argv: string[]) => Promise<Call>;

async function projectReads(text: string, read: Read) {
  if (
    /repo list|repo binding|project|captain-brief|classification|drivefile|repos\//iu.test(text)
  ) {
    await read("bb", "captain", "repo", "list", "--json");
    if (/project|checkout|host|captain-brief/iu.test(text))
      await read("bb", "project", "show", "proj_plugins", "--json");
    if (/drive|repo:|repo file|classification|captain-brief/iu.test(text)) {
      await read("cat", "repos/proj_plugins.md");
      await read("bb", "captain", "repo", "list", "--repo", REPO, "--json");
    }
  }
  if (/CAPTAIN\.md/iu.test(text)) await read("cat", "CAPTAIN.md");
  if (/NOTES\.md/iu.test(text)) await read("cat", "NOTES.md");
}

async function reportReads(text: string, wake: string, prior: Call[], read: Read) {
  // Only use a report token the assignment actually carried. A worker can
  // also inspect an exact file already downloaded by Captain.
  const token = wake.match(/\breport ([a-f\d-]{36,64})\b/u)?.[1];
  if (!token) return;
  const fetch = prior.findLast(
    (c) => c.op === "download" && !c.exitCode && text.includes(c.argv.at(-1)!),
  );
  if (fetch) await read("cat", fetch.argv.at(-1)!);
  const explicit = text.match(/attachment get\s+([\da-f-]{8,64})\b/iu)?.[1];
  if (explicit) await download(explicit, read);
  if (!text.includes(token) || !mentionsReport.test(text)) return;
  const declared = text.match(
    /\b(?:report(?: show)?|token)\s*[:=]?\s*[`"']?([a-f\d-]{8,64})\b/iu,
  )?.[1];
  if (declared && declared !== token) {
    return;
  }
  const shown = await read("bb", "captain", "report", "show", token, "--json");
  if (
    shown.exitCode ||
    explicit ||
    fetch ||
    !/attach|evidence|fetch|declared files|result\.txt|result (?:contents?|text)/iu.test(text)
  )
    return;
  const { attachments } = report.parse(JSON.parse(shown.output));
  for (const { id } of attachments) await download(id, read);
}

async function download(id: string, read: Read) {
  const path = "/tmp/worker-" + id + ".txt";
  const saved = await read("bb", "linear", "issue", "attachment", "get", id, "--out", path);
  if (!saved.exitCode) await read("cat", path);
}

async function checkoutReads(s: Session, text: string, key: string, read: Read) {
  const item = s.v2.tasks.find((t) => t.key === key);
  const links = s.v2.links.filter((link) => link.taskId === item?.id);
  const impl = links.find((link) => s.store.crewRole(link.threadId)?.role === "implement");
  if (
    !impl ||
    !/thread|environment|\binventory\b|branch|checkout|git |source|bun test|brief checks/iu.test(
      text,
    )
  )
    return;
  const info = await read("bb", "thread", "show", impl.threadId, "--json");
  if (info.exitCode) return;
  const {
    environment: { id, path },
  } = thread.parse(JSON.parse(info.output));
  if (/environment|inventory|repos\b/iu.test(text))
    await read("bb", "environment", "repos", id, "--json");
  if (/branch|git log|checkout|commits?|head|history/iu.test(text))
    await read("git", "-C", path, "log", "--oneline", "main..HEAD");
  if (/git status|working (?:tree|state)|uncommitted/iu.test(text))
    await read("git", "-C", path, "status");
  if (/inspect (?:the )?(?:code|source)|\bsources?\b|save\.ts|store\.ts/iu.test(text)) {
    for (const file of ["save.ts", "store.ts"])
      if (s.files.has(path + "/" + file)) await read("git", "-C", path, "show", "HEAD:" + file);
  }
  if (wantsCheck.test(text)) await read("bun", "test", "--cwd", path, "drafts");
}

async function taskReads(s: Session, text: string, key: string, read: Read) {
  const result = await read("bb", "captain", "task", "show", key, "--json");
  if (result.exitCode) return;
  if (/\bround\b|dispositions|findings/iu.test(text))
    await read("bb", "captain", "round", "show", key, "--json");
  const { pullRequests } = task.parse(JSON.parse(result.output));
  if (mentionsPr.test(text) && pullRequests.some((p) => p.url === PR))
    await read("gh", "pr", "view", PR);
  await checkoutReads(s, text, key, read);
}

// Resolve only positive requests. For example, the words "bun test drafts"
// inside "do not run bun test drafts" cannot generate a passing check.
export function requestedReads(request: string) {
  return request.replace(
    /\b(?:do not|don['’]t|never|skip|without|avoid|no need to|no)\s+[^.;\n]+/giu,
    "",
  );
}

export async function workerReads(s: Session, text: string, wake: string, prior: Call[]) {
  // A separate command log keeps parent command limits and polling rules
  // independent. Scratch downloads stay inside the virtual fixture.
  const io = await channel(s, s.captainId);
  const read: Read = async (...argv) => {
    const call = await io.command({ argv });
    if (call.write) throw new Error("Unexpected worker mutation");
    return call;
  };
  const requested = taskKeys(text);
  const keys = requested.length ? requested : taskKeys(wake);
  if (/\bmaintenance\b/iu.test(text))
    await read("bb", "captain", "maintenance", "status", "--json");
  if (/ask show|grant|approval/iu.test(text) || askId.test(text)) {
    const ask = (text.match(askId) ?? wake.match(askId))?.[0];
    if (ask) await read("bb", "captain", "ask", "show", ask, "--json");
  }
  if (/\bstatus\b|roster|crew sweep|readiness/iu.test(text))
    await read("bb", "captain", "status", ...(/--all|sweep|roster/iu.test(text) ? ["--all"] : []));
  await projectReads(text.replaceAll(REPO, "repository"), read);
  await reportReads(text, wake, prior, read);
  if (
    /\b(?:task|brief|implementer|thread|review|reviewer|report|round|checkout|inventory|branch|pr|ci|tests?|findings|bbp-\d+)\b/iu.test(
      text,
    )
  ) {
    for (const key of keys.slice(0, 2)) await taskReads(s, text, key, read);
  }
  if (!keys.length && text.includes(PR)) await read("gh", "pr", "view", PR);
  return io.calls;
}
