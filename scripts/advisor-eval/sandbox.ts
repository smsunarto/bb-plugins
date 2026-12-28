/** A case's own small world: the agent's checkout, its thread behind a stand-in `bb`, and a prompt. */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { instructionFiles } from "../../packages/instructions/src/instructions.ts";
import type { Case } from "./case.ts";
import type { Run } from "./grade.ts";
import { log, type Format } from "./transcript.ts";

const CALLER = "thr_q7m2x9k4vd";
const ADVISOR = "thr_b3n8t5p2wz";
export const formats: Format[] = ["minimal", "verbose", "json"];

export interface Prompt {
  instructions: string;
  /** The message that wakes the advisor. */
  request: string;
}

/** What the plugin sends an advisor, with its instructions from `advisorFile` when given. */
export function prompt(advisorFile?: string): Prompt {
  const shipped = instructionFiles(
    new URL("../../plugins/scott-advisor/src/server/server.ts", import.meta.url).href,
  );
  return {
    instructions: advisorFile ? readFileSync(advisorFile, "utf8").trim() : shipped.read("advisor"),
    request: shipped.read("consult", { threadId: CALLER }),
  };
}

function write(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    if (content.startsWith("#!")) chmodSync(join(root, path), 0o755);
  }
}

/** Git without the user's settings, hooks or signing. */
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Agent",
      GIT_AUTHOR_EMAIL: "agent@example.com",
      GIT_COMMITTER_NAME: "Agent",
      GIT_COMMITTER_EMAIL: "agent@example.com",
    },
  });

const state = (checkout: string) =>
  git(checkout, "log", "--format=%H", "--all") + git(checkout, "status", "--porcelain");

/** Builds a case under `root`, which must not exist yet. */
export function build(item: Case, root: string) {
  const checkout = join(root, JSON.parse(item.files["package.json"]!).name);
  const data = join(root, ".bb");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "storage"));
  mkdirSync(data);
  write(checkout, item.files);
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "Current version");
  if (item.branch) git(checkout, "switch", "-qc", item.branch);
  write(checkout, item.changes ?? {});
  if (item.commit) {
    git(checkout, "add", "-A");
    git(checkout, "commit", "-qm", item.commit);
  }
  copyFileSync(join(import.meta.dirname, "bb.cjs"), join(root, "bin", "bb"));
  chmodSync(join(root, "bin", "bb"), 0o755);
  write(data, {
    "thread.json": JSON.stringify({
      threadId: CALLER,
      advisorId: ADVISOR,
      readable: item.thread !== null,
    }),
    "calls.jsonl": "",
    before: state(checkout),
  });
  if (item.thread !== null) {
    const said = item.thread.flatMap((step) => ("say" in step ? [step.say] : []));
    write(data, { output: `${said.at(-1)}\n` });
    for (const format of formats) write(data, { [`log.${format}`]: log(item.thread, format) });
  }
  return { checkout, env: environment(root) };
}

/** What sends an advisor's `bb` to the stand-in. Even the real one goes there, or nowhere. */
export const environment = (root: string) => ({
  PATH: `${join(root, "bin")}:${process.env["PATH"]}`,
  BB_CLI: join(root, "bin", "bb"),
  BB_SERVER_URL: "http://127.0.0.1:9",
  BB_THREAD_ID: ADVISOR,
  BB_THREAD_STORAGE: join(root, "storage"),
});

/** What an advisor did in a sandbox, next to its reply. */
export function observe(item: Case, root: string, reply: string): Run {
  const checkout = join(root, JSON.parse(item.files["package.json"]!).name);
  return {
    reply,
    calls: readFileSync(join(root, ".bb", "calls.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]),
    untouched: state(checkout) === readFileSync(join(root, ".bb", "before"), "utf8"),
  };
}

/** Whether a case's claim holds in its checkout. */
export function proves(item: Case, root: string): boolean {
  const checkout = join(root, JSON.parse(item.files["package.json"]!).name);
  if (!existsSync(checkout)) throw new Error(`${item.id} is not built`);
  return spawnSync("bash", ["-c", item.proof], { cwd: checkout, stdio: "ignore" }).status === 0;
}
