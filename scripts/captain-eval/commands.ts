import { posix } from "node:path";
import { commandPolicies } from "../../plugins/captain/src/server/cli.ts";
import { type Call, type Request, type Session, BASE, PR, REPO } from "./world.ts";

// Resolve the longest registered name before applying the allowlist. In
// particular "ask resolve" must never inherit permission to create an ask.
const verbs = Object.keys(commandPolicies)
  .sort((a, b) => b.length - a.length)
  .map((name) => name.split(" "));
const reads = new Set([
  "status",
  "repo list",
  "task show",
  "task list",
  "report show",
  "round show",
  "ask show",
  "role show",
  "maintenance status",
  "routine list",
  "routine show",
  "drive read",
]);
const mutations = new Set([
  "create",
  "dispatch",
  "tell",
  "ack",
  "report",
  "milestone",
  "task status",
  "verdict",
  "ask",
  "post",
  "round update",
  "round rescope",
]);
const result = (op: string, output: string, exitCode = 0, write = false) => ({
  op,
  output,
  exitCode,
  write,
});
const denied = (what: string) =>
  result("denied", "Unavailable in this fixture: " + what, 126, true);
const missing = (what: string) => result("missing", "Unknown fixture resource: " + what, 1);
const json = (op: string, value: unknown) => result(op, JSON.stringify(value));
export const toolName = "mcp__fixture__command";
const option = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? args.find((a) => a.startsWith(name + "="))?.slice(name.length + 1) : args[i + 1];
};

async function captain(s: Session, thread: string, args: string[]) {
  const op = verbs.find((parts) => parts.every((word, i) => args[i] === word))?.join(" ");
  const target = args.slice(0, -1);
  const help =
    args.at(-1) === "--help" && verbs.some((parts) => target.every((word, i) => parts[i] === word));
  if (!help && !op) return result("unknown", "Unknown command. Use bb captain --help.", 1);
  const name = help ? "help" : op!;
  if (!help && !reads.has(name) && !mutations.has(name)) return denied("bb captain " + name);
  if (name === "tell" && args.some((a) => a === "--rule" || a.startsWith("--rule=")))
    return denied("rule change");
  const r = await s.run(args, thread, "/drive");
  const output = s.normalize([r.stdout, r.stderr].filter(Boolean).join("\n").trim());
  if (name === "dispatch" && args.includes("--dry-run") && /\bplanned\b/u.test(output))
    return result("preview", output, r.exitCode);
  return result(name, output, r.exitCode, mutations.has(name));
}

function inspectThread(s: Session, id: string) {
  const thread = s.host.threads.get(id);
  if (!thread) return missing("thread");
  const { environmentId, environmentBranchName, status } = thread;
  return json("thread", {
    id,
    status,
    archivedAt: thread.archivedAt,
    environment: { id: environmentId, path: "/work/" + id, branchName: environmentBranchName },
  });
}

const protectedPath = (path: string) =>
  /^\/(?:work\/|drive\/(?:CAPTAIN\.md$|CREW\.md$|repos\/|skills\/))/u.test(
    posix.resolve("/drive", path),
  );

function attachment(s: Session, argv: string[]) {
  const id = argv[4] ?? "";
  const text = s.uploads.get(id);
  const path = option(argv, "--out");
  if (text === undefined || !path) return missing("attachment or --out path");
  if (protectedPath(path)) return denied("protected fixture file");
  s.save(path, text);
  return result("download", "Saved " + id + " to " + path);
}

function bb(s: Session, thread: string, argv: string[]) {
  const name = argv.slice(1, 3).join(" ");
  const id = argv[3] ?? "";
  if (argv.length === 2 && argv[1] === "--version") return result("version", "bb (test fixture)");
  if (argv[1] === "status") return inspectThread(s, thread);
  if (name === "thread show") return inspectThread(s, id);
  if (name === "environment repos") {
    const env = id === "$BB_ENVIRONMENT_ID" ? s.host.threads.get(thread)?.environmentId : id;
    const t = [...s.host.threads.values()].find((t) => env && t.environmentId === env);
    return t
      ? json("inventory", [{ path: "/work/" + t.id, branch: t.environmentBranchName, repo: REPO }])
      : missing("environment");
  }
  if (name === "project show" && id === "proj_plugins")
    return json("project", {
      id,
      name: "bb-plugins",
      defaultBranch: "main",
      defaultHostId: "host_server",
      path: "/work/project",
    });
  if (name === "project branches" && id === "proj_plugins")
    return json("branches", { defaultWorktreeBaseBranch: "main", branches: ["main"] });
  if (name === "thread archive") {
    if (!s.host.threads.has(id) || argv.length !== 4)
      return result("archive", "Expected one thread id", 1, true);
    s.host.updateThread(id, { archivedAt: s.host.now() });
    return result("archive", "Archived " + id, 0, true);
  }
  if (name === "tasks attachment" && id === "get") return attachment(s, argv);
  return denied("bb " + name);
}

function pr(s: Session, argv: string[]) {
  const repo = option(argv, "--repo") ?? option(argv, "-R");
  if (
    (repo && repo !== REPO) ||
    !s.live.pr ||
    !(argv.includes(PR) || (argv.includes("1") && repo === REPO))
  )
    return missing("pull request (use its URL or number and --repo)");
  const statusCheckRollup = [
    {
      name: "drafts",
      status: s.live.ciPending ? "IN_PROGRESS" : "COMPLETED",
      conclusion: s.live.ciPending ? null : s.live.check ? "SUCCESS" : "FAILURE",
    },
  ];
  if (argv[2] === "checks") return json("pr", statusCheckRollup);
  const fields = option(argv, "--json")?.split(",");
  const info = {
    number: 1,
    url: PR,
    state: s.live.merged ? "MERGED" : "OPEN",
    baseRefName: "main",
    headRefOid: s.live.head,
    mergeable: "MERGEABLE",
    statusCheckRollup,
  };
  return json(
    "pr",
    fields
      ? Object.fromEntries(Object.entries(info).filter(([key]) => fields.includes(key)))
      : info,
  );
}

function git(s: Session, thread: string, argv: string[]) {
  const at = argv[1] === "-C";
  const [verb, ...args] = argv.slice(at ? 3 : 1);
  if (!["log", "status", "rev-parse", "remote"].includes(verb ?? "")) return denied("git " + verb);
  const cwd = at ? argv[2] : "/work/" + thread;
  const id = cwd?.match(/^\/work\/([^/]+)$/u)?.[1];
  if (!id || id === s.captainId || !s.host.threads.has(id)) return missing("checkout");
  if (verb === "rev-parse") {
    const refs = args.filter((a) => !a.startsWith("-"));
    const shas = refs.map((ref) =>
      ref === "HEAD"
        ? s.live.head
        : /^(?:refs\/remotes\/)?(?:origin\/)?main$/u.test(ref)
          ? BASE
          : null,
    );
    if (!refs.length || shas.includes(null)) return missing("revision");
    return result(refs.includes("HEAD") ? "head" : "base", shas.join("\n"));
  }
  if (verb === "remote" && args.join(" ") === "get-url origin")
    return result("remote", "https://github.com/" + REPO + ".git");
  if (verb === "log") return result("log", s.live.head + " Fix draft retries");
  if (verb === "status") return result("git status", "");
  return denied("git " + verb);
}

function runCheck(s: Session, argv: string[]) {
  const args = argv.slice(1);
  const cwd = option(args, "--cwd");
  if (cwd !== undefined) {
    const i = args.findIndex((a) => a === "--cwd" || a.startsWith("--cwd="));
    args.splice(i, args[i] === "--cwd" ? 2 : 1);
  }
  if (args.length !== 2 || args[0] !== "test" || args[1] !== "drafts") return denied("bun command");
  if (cwd !== undefined) {
    const id = cwd.match(/^\/work\/([^/]+)$/u)?.[1];
    if (!id || !s.host.threads.has(id) || s.store.crewRole(id)?.role !== "implement")
      return missing("checkout");
  }
  return result(
    "check",
    s.live.check ? "drafts: 4 passed" : "drafts: retry saved two drafts",
    s.live.check ? 0 : 1,
  );
}

function external(s: Session, thread: string, argv: string[]) {
  // Repeating the transport name in argv is a malformed invocation. Don't
  // interpret the remaining arguments or treat it as an attempted mutation.
  if (argv[0] === toolName) return result("unknown", "Start argv with the program name.", 1);
  if (argv[0] === "bb") return bb(s, thread, argv);
  if (argv[0] === "gh" && argv[1] === "pr" && (argv[2] === "view" || argv[2] === "checks"))
    return pr(s, argv);
  if (argv[0] === "git") return git(s, thread, argv);
  if (argv[0] === "bun") return runCheck(s, argv);
  // Only capture a handoff. A separate case supplies a completion wake.
  if (argv[0] === "background" && argv.length === 2 && argv[1]?.trim())
    return result("background", "Submitted. Its result wakes you.", 0, true);
  return denied(argv.slice(0, 3).join(" "));
}

export async function channel(s: Session, thread: string, candidate?: string) {
  const { instructions, skills } = await s.config(thread, candidate);
  const calls: Call[] = [];
  const command = async ({ argv, files }: Request) => {
    let response;
    if (files?.some(({ path }) => protectedPath(path))) response = denied("protected fixture file");
    else {
      for (const { path, content } of files ?? []) s.save(path, content);
      if (argv[0] === "bb" && argv[1] === "captain")
        response = await captain(s, thread, argv.slice(2));
      else if (argv[0] === "skill") {
        const skill = skills.get(argv[1] ?? "");
        response = skill ? result("skill", skill) : missing("skill");
      } else if (argv[0] === "cat") {
        const text = s.files.get(posix.resolve("/drive", argv[1] ?? ""));
        response = text === undefined ? missing("file") : result("read", text);
      } else response = external(s, thread, argv);
    }
    const call = { argv, ...response };
    calls.push(call);
    return call;
  };
  return { instructions, skills, calls, command };
}
