import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMPONENTS } from "../../genui/core/catalog.ts";
import { ASKING_CALLS, MAX_REPLY_LENGTH, replyKeepReason } from "../lib/last-reply.ts";

const asksUser = (reply: string) => replyKeepReason(reply, null) === "asks the user";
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
    [
      "a question after a double-backtick span",
      "Fixed ``foo ` bar`` — should I merge this now? See `baz`.",
    ],
    [
      "a question after a fence that shows another fence",
      "Updated:\n```markdown\nStart with:\n```ts\nconst x = 1;\n```\n\nApply this to the others?",
    ],
    ["a question in a code span", "Next is `Should I merge it?` in the queue."],
    ["a question after a link", "See https://x.dev/?q=1. Ship it?"],
    ["a question that ends in a link", "Post it at https://x.dev/a?"],
    ["a question run into a link", "Ship it?https://x.dev/a"],
    ["a question as a link", "[Ship it?](https://x.dev/?q=1)"],
    ["an uppercase UI fence", 'Done.\n\n```UI\nCard("Next", [Button("Deploy")])\n```'],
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

describe("whether a reply shows a change", () => {
  const targets = (value: unknown) => encodeURIComponent(JSON.stringify(value));
  const landed = '::source-control-landed{prs="acme/web#1"}';
  const shown: [what: string, reply: string, title: string | null][] = [
    ["a pull request card", '::source-control{pr="acme/web#12"}', null],
    ["a card for the checkout", "Done.\n\n::source-control", null],
    ["a card for a branch", '::source-control{path="/w/x" branch="b"}', null],
    ["an old card's pull request", `::code-review{targets="${targets([{ pr: "a/b#1" }])}"}`, null],
    ["an old card's branch", `::code-review{targets="${targets([{ branch: "0123" }])}"}`, null],
    ["a landed card without the 🚀", landed, "Ship it"],
    ["a landed card without a title", landed, null],
    ["another card beside the landed one", `${landed}\n::source-control`, "🚀 Ship it"],
    ["an old card beside the landed one", `${landed}\n::code-review{pr="a/b#1"}`, "🚀 Ship it"],
    ["a pull request link", "Opened https://github.com/acme/web/pull/3/files.", null],
    ["a pull request link and no card, under the 🚀", "See acme.dev/a/b/pull/3.", "🚀 Ship it"],
    [
      "a link the landed card doesn't list",
      `Merged https://github.com/acme/web/pull/1. Follow-up PR: https://github.com/acme/client/pull/17.\n\n${landed}`,
      "🚀 Fix web",
    ],
    [
      "a link beside a landed card that lists commits only",
      'Pushed hotfix to main. Follow-up PR: https://github.com/acme/web/pull/42.\n\n::source-control-landed{commits="acme/web@abcdef1"}',
      "🚀 Hotfix",
    ],
    [
      "a link beside the landed card's name in prose",
      "Documented `::source-control-landed` in https://github.com/acme/web/pull/99.",
      "🚀 Ship docs",
    ],
    [
      "a link beside a landed card quoted in a sentence",
      'Write `::source-control-landed{prs="acme/web#99"}` for https://github.com/acme/web/pull/99.',
      "🚀 Ship docs",
    ],
    ...[
      "https://github.com/acme/web/pull/17",
      "https://github.com/acme/website/pull/1",
      "https://github.com/notacme/web/pull/1",
      "https://github.com/other/acme/web/pull/1",
      "https://notgithub.com/acme/web/pull/1",
      "https://gitlab.com/acme/web/-/merge_requests/1",
      "https://github.com/acme/web/pull/1?next=https://github.com/acme/web/pull/2",
    ].map((link): [string, string, string] => [
      `${link} beside a landed card for acme/web#1`,
      `See ${link}\n\n${landed}`,
      "🚀 Ship it",
    ]),
  ];
  for (const [what, reply, title] of shown) {
    it(`sees ${what}`, () => assert.equal(replyKeepReason(reply, title), "shows a change"));
  }

  it("passes the landed cards of a thread with the 🚀, and an issue's number", () => {
    const linked = `Merged https://github.com/acme/web/pull/1.\n\n${landed}`;
    assert.equal(replyKeepReason(linked, "🚀 Ship it"), null);
    assert.equal(replyKeepReason(`Shipped.\n\n${landed}\n${landed}`, "🚀 Ship it"), null);
    assert.equal(replyKeepReason("Fixes acme/web#9.", null), null);
  });

  const listing = '::source-control-landed{account="me" prs="acme/client#17 Acme/Web#1"}';
  for (const link of [
    "https://github.com/acme/web/pull/1",
    "[#17](https://github.com/ACME/client/pull/17/files), https://github.com/acme/web/pull/1.",
  ]) {
    it(`passes ${link} when the landed card lists it`, () =>
      assert.equal(replyKeepReason(`Merged ${link}\n\n${listing}\n`, "🚀 Fix web"), null));
  }
});

describe("a long reply", () => {
  const parts = {
    "blank lines": " \n",
    newlines: "\n",
    "unclosed links": "](",
    "unclosed cards": "::source-control{",
    "one long word": "a",
    "nested quotes": "> ",
    backticks: "`",
    "backticks and questions in URLs": "`://?a",
    "URLs without an end": "https://x/?a.",
    "fence openings": "``` ",
    "ui fences": "```ui ",
    "half-written calls": "Button Waiting on questions ",
    "half-written keys": "```ui questions : [ ",
    "spaces after a call": "```ui Waiting(          ",
    "pull request paths": "/pull/",
    "pull request links": "https://github.com/a/b/pull/1 ",
    "links run together": "github.com/a/b/pull/",
    "one long repository name": "github.com/a-github.com",
    "unclosed landed cards": "::source-control-landed{",
    "half-written landed cards": '\n::source-control-landed{prs="',
    "half-written card lists": ' prs="',
    "landed cards": '\n::source-control-landed{prs="a/b#1"}',
  };
  /** The fastest of three runs, so another process's work doesn't count. */
  const cost = (reply: string) =>
    Math.min(
      ...[1, 2, 3].map(() => {
        const start = performance.now();
        replyKeepReason(reply, "🚀 Ship it");
        return performance.now() - start;
      }),
    );
  for (const [what, part] of Object.entries(parts)) {
    it(`is read in linear time when it is all ${what}`, () => {
      for (const kilobytes of [50, 200]) {
        const length = kilobytes * 1024;
        const reply = part.repeat(Math.ceil(length / part.length)).slice(0, length);
        const ms = cost(reply);
        assert.ok(ms < kilobytes, `${kilobytes} KB took ${ms.toFixed(1)} ms`);
      }
    });
  }

  it("is read in linear time when one landed card lists it all", () => {
    const keys = "acme/web#1 ".repeat(9_000);
    const links = "https://github.com/acme/web/pull/1 ".repeat(2_800);
    const ms = cost(`${links}\n::source-control-landed{prs="${keys}"}`);
    assert.ok(ms < 200, `took ${ms.toFixed(1)} ms`);
  });

  it("isn't read past the limit, and keeps the thread", () => {
    assert.equal(replyKeepReason("a".repeat(MAX_REPLY_LENGTH), null), null);
    assert.equal(replyKeepReason("a".repeat(MAX_REPLY_LENGTH + 1), null), "unreadable");
  });
});
