import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMPONENTS } from "../../genui/core/catalog.ts";
import { ASKING_CALLS, asksUser, pullRequestsIn } from "../lib/last-reply.ts";

const ui = (code: string) => `Done.\n\n\`\`\`ui\n${code}\n\`\`\`\n\nAll checks pass.`;

describe("whether a reply asks the user something", () => {
  const asking: [string, string][] = [
    ["a Your turn heading", "Done.\n\n## Your turn\n\nPick one."],
    ["a bold Your turn", "Done.\n\n**Your turn:** pick one."],
    ["a question in prose", "It is ready. Should I deploy it? I recommend yes."],
    ["a Waiting item on the user", ui('Card("PR 8", [Waiting([{what: "Token", on: "you"}])])')],
    ["a subagent waiting on the user", ui('Agents([{name: "a", status: "waiting", on: "you"}])')],
    ["a Waiting list from a file", ui('Waiting(Load("waiting.json"))')],
    ["a Handoff with questions", ui('Handoff("Ship", questions: ["Which region"])')],
    ["an app that writes the answer", "```app\n<a onclick=\"genui.answer('x')\">x</a>\n```"],
    ["a control in an unclosed fence", '```ui\nCard("Next", [Button("Deploy")])'],
    ["a control in a quoted fence", '> ```ui\n> Button("Deploy")\n> ```'],
    ...ASKING_CALLS.map((name): [string, string] => [name, ui(`${name}($x, [])`)]),
  ];
  for (const [what, reply] of asking) {
    it(`sees ${what}`, () => assert.equal(asksUser(reply), true));
  }

  const telling: [string, string][] = [
    ["a plain report", "All four pull requests are merged."],
    ["report cards", ui('Handoff("Ship it", status: "done", questions: [])\nAcceptance([])')],
    ["a wait on CI", ui('Waiting([{what: "Checks", on: "ci"}])')],
    [
      "a question mark in code or a link",
      "Ran `a ?? b` and [docs](https://x.dev/?q=1) https://x.dev/?a=b",
    ],
    ["a question mark in a code block", "Fixed.\n\n```ts\nconst a = b ? c : d;\n```\n"],
    ["a control named outside GenUI", "I renamed Button(label) to Action(label)."],
  ];
  for (const [what, reply] of telling) {
    it(`passes ${what}`, () => assert.equal(asksUser(reply), false));
  }

  it("lists every GenUI component the user answers with", () => {
    const inputs = Object.entries(COMPONENTS)
      .filter(([, spec]) => spec.group === "Inputs")
      .map(([name]) => name);
    assert.ok(inputs.length > 10);
    assert.deepEqual([...ASKING_CALLS], [...inputs, "Decision", "Plan", "Send"].sort());
  });
});

describe("the pull requests a reply names", () => {
  const ref = (owner: string, repo: string, number: number) => ({ owner, repo, number });

  it("reads cards and links once each, and not bare issue references", () => {
    const reply = `Fixes acme/web#9. Opened https://github.com/acme/web/pull/3/files.

::source-control{pr="acme/api#12"}
::source-control-landed{prs="acme/web#1 Acme/Web#3" commits="acme/web@abcdef1"}`;
    assert.deepEqual(pullRequestsIn(reply), {
      refs: [ref("Acme", "Web", 3), ref("acme", "api", 12), ref("acme", "web", 1)],
      unnamed: false,
    });
  });

  it("says when a card names its work without a pull request", () => {
    for (const card of ['path="/w/x" branch="b"', 'branch="b"', 'key="gh%3Aa"', 'changes="%5B"'])
      assert.equal(pullRequestsIn(`::source-control{${card}}`).unnamed, true, card);
    // The thread's own checkout, which Source Control reads itself.
    assert.deepEqual(pullRequestsIn("::source-control"), { refs: [], unnamed: false });
  });
});
