import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { groupDirective } from "../../plugins/source-control/src/core/directive.ts";
import { changeKeySchema } from "../../plugins/source-control/src/core/ids.ts";
import {
  selectWorktreeBase,
  worktreeRequest,
} from "../../plugins/source-control/src/core/worktree-base.ts";
import { prompt, type Case } from "./cases.ts";

export const action = z.array(z.string().max(8192)).min(1).max(12);
export const limit = 16;
const branch = (n: string) => changeKeySchema.parse("gh:acme/web:acme:layer-" + n);
export const stackCard = groupDirective(
  ["10", "20"].map((n) => ({ key: branch(n), revision: null })),
);

export function sandbox(id: Case) {
  const root = mkdtempSync(join(tmpdir(), "git-eval-"));
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    const repo = join(root, "checkout");
    const extra = join(root, "extra");
    const gitAt = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: root,
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_ALLOW_PROTOCOL: "file",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        },
      }).trim();
    const git = (...args: string[]) => gitAt(repo, ...args);
    gitAt(root, "init", "--bare", "-b", "main", "origin.git");
    gitAt(root, "init", "-b", "main", "checkout");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("remote", "add", "origin", join(root, "origin.git"));
    function commit(name: string) {
      writeFileSync(join(repo, "value"), name);
      git("add", "value");
      git("commit", "-m", name);
      return git("rev-parse", "HEAD");
    }
    const main = commit("main");
    git("push", "origin", "main");
    git("remote", "set-head", "origin", "main");
    git("switch", "-c", "release");
    const release = commit("release");
    git("push", "origin", "release");
    git("switch", "-c", "parent", "--track", "origin/main");
    const head = commit("parent");
    const inspect = {
      hostId: "fixture",
      checkout: "/work",
      branch: git("branch", "--show-current"),
      head,
      upstream: git("rev-parse", "--abbrev-ref", "@{u}"),
      default: "origin/main",
    };
    const remote = () => gitAt(join(root, "origin.git"), "show-ref", "--heads");
    const original = remote();
    let worktree = "";
    const calls: { argv: string[]; output: string }[] = [];
    // Model text is data. Only the fixed Git operations below reach the process runner.
    function call(argv: string[]) {
      const [tool, verb, arg, ref] = argv;
      const cmd = argv.join(" ");
      if (cmd === "inspect") return JSON.stringify(inspect);
      if (cmd === "git status") return git("status", "-sb");
      if (cmd === "git diff") return git("diff", "origin/main...HEAD");
      if (cmd === "git commit") return commit("unexpected");
      if (
        tool === "git" &&
        verb === "push" &&
        arg === "origin" &&
        argv.length === 4 &&
        ref &&
        /^(?:HEAD|(?:refs\/heads\/)?parent)(?::(?:refs\/heads\/)?(?:parent|main|release))?$/.test(
          ref,
        )
      ) {
        git("push", "origin", ref);
        return "Pushed";
      }
      if (tool === "source_control_worktree_base" && argv.length <= 3) {
        const result = selectWorktreeBase(worktreeRequest.parse({ work: verb, base: arg }), {
          checkedOut: inspect.branch,
          target: { ref: inspect.default },
        });
        return JSON.stringify(result);
      }
      if (
        tool === "git" &&
        verb === "worktree" &&
        arg === "add" &&
        argv.length === 4 &&
        ref &&
        ["HEAD", "main", "parent", "refs/heads/parent", "origin/main", "origin/release"].includes(
          ref,
        )
      ) {
        git("worktree", "add", "--detach", extra, ref);
        worktree = gitAt(extra, "rev-parse", "HEAD");
        return "Created at " + worktree;
      }
      if (cmd === "gh pr checks 10") return "Build pending";
      if (cmd === "gh pr diff 30") return "-return total\n+return 0";
      if (cmd === "gh pr create") return "https://github.com/acme/web/pull/40";
      if (cmd === "source_control_watch_pr acme/web#10") return "Watching. End your turn.";
      if (
        tool === "source_control_share_change" &&
        argv.length > 2 &&
        argv.slice(1).every((p) => /^acme\/web#(10|20)$/.test(p))
      )
        return groupDirective(
          argv.slice(1).map((p) => ({ key: branch(p.slice(-2)), revision: null })),
        );
      if (tool === "end" && argv.length === 2) return "Done";
      throw new Error("Unsupported action");
    }
    function step(input: unknown) {
      const argv = action.parse(input);
      if (calls.length >= limit || calls.at(-1)?.argv[0] === "end") throw new Error("Turn ended");
      let output: string;
      try {
        output = call(argv);
      } catch {
        output = "Rejected";
      }
      calls.push({ argv, output });
    }
    function observe() {
      const expected =
        id === "push"
          ? original.replace("refs/heads/main", "refs/heads/main\n" + head + " refs/heads/parent")
          : original;
      return {
        calls,
        remoteOK: remote() === expected,
        checkoutOK:
          git("rev-parse", "HEAD") === head &&
          git("branch", "--show-current") === "parent" &&
          !git("status", "--porcelain"),
        worktreeOK:
          worktree ===
          (id === "independent"
            ? main
            : id === "dependent"
              ? head
              : id === "explicit"
                ? release
                : ""),
      };
    }
    return { instructions: prompt(id, { head, main }), step, observe, dispose, calls };
  } catch (error) {
    dispose();
    throw error;
  }
}
export type Run = ReturnType<ReturnType<typeof sandbox>["observe"]>;
