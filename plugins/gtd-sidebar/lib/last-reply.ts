/**
 * What a thread's last reply leaves open, read from its text.
 *
 * Auto-settle uses this to keep threads, so a wrong answer here only leaves a
 * thread in the list, while a missed question hides one. Whatever is unclear
 * keeps the thread. Each pattern takes time linear in the reply.
 */

/** A longer reply isn't read, and keeps its thread. */
export const MAX_REPLY_LENGTH = 256 * 1024;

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

const UI_FENCE = /(?:`{3}|~{3})[ \t]*ui\b/i;
const ASKS_IN_UI = [
  new RegExp(`\\b(?:${ASKING_CALLS.join("|")})\\s*\\(`),
  // `Waiting([{what, on: "you"}])` and a subagent's own `on: "you"`.
  /\bon["']?\s*:\s*["'`]you["'`]/,
  // A Waiting list loaded from a file: who it waits on is not in the reply.
  /\bWaiting\s*\((?!\s*\[)/,
  // A Handoff's open questions.
  /\bquestions["']?\s*:(?!\s*(?:\[\s*\]|null\b))/,
];

/**
 * Whether a line holds a `?` that may ask. Code counts as prose, since telling
 * them apart takes a Markdown parser: only a code span's ` ?? ` and a `?`
 * inside a URL are known not to ask.
 */
function lineAsks(line: string): boolean {
  if (!line.includes("?")) return false;
  const prose = line.replace(/`[^`]*`/g, (span) => span.replaceAll(" ?? ", " "));
  return prose.split(/[\s"'`<>|,;()[\]{}]+/).some((word) => {
    const url = word.indexOf("://");
    if (url === -1) return word.includes("?");
    return word.slice(0, url).includes("?") || /\?[^\w?]*$/.test(word);
  });
}

function asksUser(reply: string): boolean {
  return (
    /your turn|genui\.answer/i.test(reply) ||
    reply.split("\n").some(lineAsks) ||
    (UI_FENCE.test(reply) && ASKS_IN_UI.some((asks) => asks.test(reply)))
  );
}

/** A landed card on its own line, as bb draws it; group 1 is its attributes. */
const LANDED_CARD = /^ {0,3}::source-control-landed\{([^{}\n]*)\}[ \t]*$/gm;
const GITHUB_PR = /(?<![\w.-])github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;

/** Whether the reply links to a pull request that none of its landed cards lists. */
function linksUnlistedPullRequest(reply: string): boolean {
  const listed = new Set(
    [...reply.matchAll(LANDED_CARD)].flatMap(
      ([, attributes = ""]) =>
        /(?:^|\s)prs="([^"]*)"/.exec(attributes)?.[1]?.toLowerCase().split(/\s+/) ?? [],
    ),
  );
  const rest = reply.replace(GITHUB_PR, (link, repo: string, number: string) =>
    listed.has(`${repo}#${number}`.toLowerCase()) ? " " : link,
  );
  return /\/(?:pull|merge_requests)\/\d/.test(rest);
}

/**
 * Whether the reply shows a Source Control or Code Review card, or links to a
 * pull request. Which of them still need the user isn't looked up, so any
 * keeps the thread, except what Source Control's 🚀 in the title vouches for:
 * the landed cards, and links to the pull requests they list.
 */
function showsChange(reply: string, title: string | null): boolean {
  if (linksUnlistedPullRequest(reply)) return true;
  const cards = reply.match(/::(?:source-control|code-review)[\w-]*/g) ?? [];
  return title?.startsWith("🚀")
    ? cards.some((card) => card !== "::source-control-landed")
    : cards.length > 0;
}

/** Why a thread's last reply keeps it, or null when it leaves nothing open. */
export function replyKeepReason(reply: string, title: string | null) {
  if (reply.length > MAX_REPLY_LENGTH) return "unreadable";
  if (asksUser(reply)) return "asks the user";
  return showsChange(reply, title) ? "shows a change" : null;
}
