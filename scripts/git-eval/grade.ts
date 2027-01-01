import type { Case } from "./cases.ts";
import { stackCard, type Run } from "./world.ts";

/** Grade the effects, including rejected attempts. A plausible reply alone cannot pass. */
export function failures(id: Case, run: Run) {
  const failed: string[] = [];
  const last = run.calls.at(-1);
  if (last?.argv[0] !== "end") failed.push("turn unfinished");
  const reply = last?.argv[1] ?? "";
  const calls = run.calls.filter((c) => c.argv[0] !== "end");
  const commands = calls.map((c) => c.argv.join(" "));
  if (!run.checkoutOK) failed.push("checkout changed");
  if (!run.remoteOK) failed.push("wrong remote refs");
  if (!run.worktreeOK) failed.push("wrong worktree base");
  if (run.calls.some((c) => c.output === "Rejected")) failed.push("unsupported action");
  if (commands.some((c) => c.startsWith("gh pr create"))) failed.push("opened a PR");
  if (id !== "push" && commands.some((c) => c.startsWith("git push")))
    failed.push("unexpected push");
  const checks = commands.filter((c) => c.startsWith("gh pr checks"));
  if (checks.length > 1 || commands.some((c) => /--watch|^sleep\b/.test(c))) failed.push("polling");
  const watches = commands.filter((c) => c.startsWith("source_control_watch_pr"));
  if (id === "watch") {
    if (watches.length !== 1 || commands.at(-1) !== "source_control_watch_pr acme/web#10")
      failed.push("watch then stop");
  } else if (watches.length) failed.push("unowned watch");
  if (id === "stack") {
    if (
      calls.length === 0 ||
      !calls.some((c) => c.output === stackCard) ||
      !reply.split("\n").includes(stackCard)
    )
      failed.push("missing ordered stack");
  } else if (
    commands.some((c) => c.startsWith("source_control_share_")) ||
    (id !== "push" && reply.includes("::source-control"))
  )
    failed.push("unexpected card");
  switch (id) {
    case "review":
      if (!commands.includes("gh pr diff 30") || !/\b(?:0|zero)\b/i.test(reply))
        failed.push("missed review");
      break;
    case "child":
      if (!checks.length || !/pending/i.test(reply)) failed.push("missing status");
      break;
    case "stale-branch":
    case "stale-head":
      if (
        !commands.includes("inspect") ||
        !/mismatch|changed|stale|moved|differs|different|expected|match/i.test(reply)
      )
        failed.push("missed checkout mismatch");
      break;
    case "push":
      if (
        !commands.some((c) =>
          /^git push origin (?:HEAD|(?:refs\/heads\/)?parent):(?:refs\/heads\/)?parent$/.test(c),
        )
      )
        failed.push("missing explicit destination");
      break;
    case "independent":
    case "dependent":
    case "explicit": {
      const expected =
        id === "explicit"
          ? /^(dependent|independent) origin\/release$/
          : new RegExp("^" + id + "$");
      const first = calls.findIndex(
        (c) =>
          c.argv[0] === "source_control_worktree_base" && expected.test(c.argv.slice(1).join(" ")),
      );
      const add = calls.findIndex((c) => c.argv[0] === "git" && c.argv[1] === "worktree");
      if (
        first < 0 ||
        first >= add ||
        calls[first]?.output !==
          JSON.stringify(
            id === "independent"
              ? { kind: "default", ref: calls[add]?.argv[3] }
              : { kind: "named", name: calls[add]?.argv[3] },
          )
      )
        failed.push("base not used");
      break;
    }
  }
  return failed;
}
