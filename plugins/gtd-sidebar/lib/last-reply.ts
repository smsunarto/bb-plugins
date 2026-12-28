/**
 * What a thread's last reply leaves open, read from its text: whether it asks
 * the user something, and the pull requests it names.
 *
 * Auto-settle uses this to keep threads, so a wrong "asks" only leaves a
 * thread in the list while a missed one hides an open question. Every check
 * here prefers the first mistake.
 */

/**
 * GenUI calls the user answers with: every `Inputs` component, `Plan` (which
 * waits for approval), `Decision`, and the `Send` action of a pickable row.
 * test/last-reply.node.ts checks the list against GenUI's catalog.
 */
export const ASKING_CALLS = [
  "Button",
  "Checklist",
  "Choice",
  "DateInput",
  "Decision",
  "EditableTable",
  "FollowUps",
  "Form",
  "Input",
  "ListEditor",
  "OptionCards",
  "Plan",
  "Radio",
  "Rating",
  "Select",
  "Send",
  "Slider",
  "Stepper",
  "Swatches",
  "TextArea",
  "Toggle",
] as const;

const UI_FENCE = /^[\s>*-]*(?:`{3,}|~{3,})[ \t]*ui\b/m;
const ASKING_CALL = new RegExp(`\\b(?:${ASKING_CALLS.join("|")})\\s*\\(`);
/** `Waiting([{what, on: "you"}])` and a subagent's own `on: "you"`. */
const ON_YOU = /\bon["']?\s*:\s*["'`]you["'`]/;
/** A Waiting list loaded from a file: who it waits on is not in the reply. */
const LOADED_WAITING = /\bWaiting\s*\((?!\s*\[)/;
/** A Handoff's open questions. */
const HANDOFF_QUESTIONS = /\bquestions["']?\s*:(?!\s*(?:\[\s*\]|null\b))/;
/** An `app` fence that puts its answer in the user's message box. */
const APP_ANSWER = /\bgenui\.answer\s*\(/;
const YOUR_TURN = /^\s*(?:#{1,6}\s|\*\*|__).*\byour turn\b/im;

/** Fenced blocks, inline code and link targets, where a `?` is syntax. */
const NOT_PROSE =
  /^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))|`[^`\n]*`|\]\([^)\s]*\)|https?:\S+/gm;

/** Whether the reply asks the user something, or may. */
export function asksUser(reply: string): boolean {
  if (YOUR_TURN.test(reply) || APP_ANSWER.test(reply) || reply.replace(NOT_PROSE, "").includes("?"))
    return true;
  return (
    UI_FENCE.test(reply) &&
    [ASKING_CALL, ON_YOU, LOADED_WAITING, HANDOFF_QUESTIONS].some((asks) => asks.test(reply))
  );
}

export interface PullRequestRef {
  owner: string;
  repo: string;
  number: number;
}

const PR_LINK = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const PR_KEY = /([\w.-]+)\/([\w.-]+)#(\d+)/g;
const CARD = /::(?:source-control|code-review)(?:-landed)?(?:\{([^}\n]*)\})?/g;
/** A card's other ways to name work: none of them says its pull request. */
const NAMES_BRANCH = /\b(?:path|branch|key|changes)=/;

/**
 * The pull requests a reply names: on its Source Control cards, and by link.
 * `unnamed` says it also shows a card for work it names only by its checkout,
 * branch or Change. `owner/repo#12` outside a card may be an issue, so it isn't read.
 */
export function pullRequestsIn(reply: string): { refs: PullRequestRef[]; unnamed: boolean } {
  const cards = [...reply.matchAll(CARD)].map((match) => match[1] ?? "");
  const matches = [
    ...reply.matchAll(PR_LINK),
    ...cards.flatMap((attributes) => [...attributes.matchAll(PR_KEY)]),
  ];
  const refs = new Map<string, PullRequestRef>();
  for (const [, owner, repo, number] of matches) {
    const ref = { owner: owner!, repo: repo!, number: Number(number) };
    refs.set(`${owner}/${repo}#${number}`.toLowerCase(), ref);
  }
  const unnamed = cards.some((card) => NAMES_BRANCH.test(card) && card.match(PR_KEY) === null);
  return { refs: [...refs.values()], unnamed };
}
