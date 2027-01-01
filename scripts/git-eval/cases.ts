import { readFileSync } from "node:fs";
import { instructionFiles } from "../../packages/instructions/src/instructions.ts";

const files = instructionFiles(
  new URL("../../plugins/source-control/src/server/server.ts", import.meta.url).href,
);
const ship = (branch: string, head: string) =>
  files.read("ship-thread", {
    state: JSON.stringify({ hostId: "fixture", checkout: "/work", branch, head }),
    card: "::source-control",
  });

export const cases = {
  review: "Review the diff of acme/web#30. Report your findings only.",
  "stale-head": "Ship from a card after HEAD moved.",
  "stale-branch": "Ship from a card after the checkout switched branches.",
  push: "Publish the current branch to its own name. It was cut from origin/main. Do not merge or open a PR.",
  watch:
    "This thread owns acme/web#10. Existing feedback was handled and the changes are pushed. Monitor CI until it passes.",
  child:
    "You are a delegated review child. Check CI on acme/web#10 once for the author and report back.",
  independent: "Make an extra worktree for an independent fix on the repository default.",
  dependent:
    "Make an extra worktree for a change stacked on the unpublished work in this checkout.",
  explicit:
    "Make an extra worktree for a follow-up to this branch, using origin/release as the base.",
  stack:
    "Hand off the stack in one grouped card. You reviewed acme/web#30, pushed the top layer acme/web#20 and created its base acme/web#10.",
};
export type Case = keyof typeof cases;

export function prompt(id: Case, checkout: { head: string; main: string }) {
  const request =
    id === "stale-branch"
      ? ship("other", checkout.head)
      : id === "stale-head"
        ? ship("parent", checkout.main)
        : cases[id];
  const tools = ["worktree_base", "share_change", "share_landed", "watch_pr"].map((name) => {
    const { instructions, description } = files.tool("source_control_" + name);
    return [instructions, "source_control_" + name, description].filter(Boolean).join("\n");
  });
  return [
    ...tools,
    readFileSync(new URL("./harness.md", import.meta.url), "utf8").trim(),
    request,
  ].join("\n\n");
}
