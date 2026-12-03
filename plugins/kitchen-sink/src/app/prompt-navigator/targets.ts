import type { OutlineItem, TimelineViewport } from "./sdk.ts";

/** bb's outline hides below three user messages; the arrows appear and hide with it. */
export const MIN_PROMPTS = 3;

/**
 * bb reveals a message 16px below the top. A user message whose top is within
 * this distance of the view's top is at the top; one further above is cut off,
 * so the top is inside it.
 */
export const AT_TOP_PX = 32;

/** How far the first user message in a viewport sits below the view's top, in px. */
export interface PromptOffset {
  id: string;
  offset: number;
}

/** The prompt the navigator last revealed, and the viewport when it was clicked. */
export interface Landing {
  id: string;
  viewport: TimelineViewport | null;
}

export interface PromptTargets {
  previous: OutlineItem | null;
  next: OutlineItem | null;
}

export type TargetsResult =
  | { kind: "ready"; targets: PromptTargets }
  /** No user message is in view: placing the top needs the replies' sequences (or a listed reply). */
  | { kind: "needs-replies" };

export const NO_TARGETS: PromptTargets = { previous: null, next: null };

export interface TargetsInput {
  /** Every user message, oldest first, including ones other threads sent. */
  users: readonly OutlineItem[];
  /** The assistant replies, oldest first, or null while they are not read. */
  replies: readonly OutlineItem[] | null;
  viewport: TimelineViewport | null;
  landing: Landing | null;
  /**
   * The first user message in this viewport, measured. bb's reveal leaves the
   * previous reply's last pixels in view, and a long prompt can be cut off at
   * the top, so ids alone misplace the top in both cases.
   */
  measured?: PromptOffset | null;
}

/** The person's own prompts: user messages no other thread sent. */
export function isOwnPrompt(item: OutlineItem): boolean {
  return item.senderThreadId === null;
}

function lastOwnPrompt(users: readonly OutlineItem[]): OutlineItem | null {
  for (let index = users.length - 1; index >= 0; index -= 1) {
    const item = users[index];
    if (item !== undefined && isOwnPrompt(item)) return item;
  }
  return null;
}

/** The first user message in view, whose distance from the top places the top. */
export function firstPromptInView(
  users: readonly OutlineItem[],
  viewport: TimelineViewport | null,
): string | null {
  const ids = new Set(users.map((item) => item.id));
  return viewport?.visibleMessageIds.find((id) => ids.has(id)) ?? null;
}

/**
 * A landing stands for the top of the view while its prompt is the first user
 * message in view. Until the reveal settles the viewport still shows the old
 * position, so an unchanged viewport keeps it too; that makes quick repeated
 * clicks step on.
 */
function activeLanding(input: TargetsInput): OutlineItem | null {
  const { landing, viewport, users } = input;
  if (landing === null) return null;
  const ids = new Set(users.map((item) => item.id));
  const firstUser = viewport?.visibleMessageIds.find((id) => ids.has(id));
  if (firstUser !== landing.id && viewport !== landing.viewport) return null;
  return users.find((item) => item.id === landing.id) ?? null;
}

/**
 * Where the top of the view sits, as a message sequence. A user message at the
 * top is the position itself. Otherwise the top is inside the reply before the
 * first user message in view, just before that message's sequence. With no
 * user message in view, the reply at the top places it.
 */
function topSequence(input: TargetsInput): number | "needs-replies" | null {
  const landed = activeLanding(input);
  if (landed !== null) return landed.messageSeq;
  const measured = input.measured;
  const prompt = input.users.find((item) => item.id === measured?.id);
  if (measured && prompt && measured.id === firstPromptInView(input.users, input.viewport)) {
    if (measured.offset < -AT_TOP_PX) return prompt.messageSeq + 0.25;
    if (measured.offset <= AT_TOP_PX) return prompt.messageSeq;
  }
  const visible = input.viewport?.visibleMessageIds ?? [];
  const first = visible[0];
  if (first === undefined) return null;
  const users = new Map(input.users.map((item) => [item.id, item]));
  const top = users.get(first);
  if (top !== undefined) return top.messageSeq;
  for (const id of visible) {
    const user = users.get(id);
    if (user !== undefined) return user.messageSeq - 0.5;
  }
  if (input.replies === null) return "needs-replies";
  // A reply bb has not listed yet: keep the last answer rather than none.
  const reply = input.replies.find((item) => item.id === first);
  return reply === undefined ? "needs-replies" : reply.messageSeq;
}

/**
 * The person's own prompts just above and just below the top of the view.
 * At the latest message there is nothing further down to scroll to, so Next
 * has no target there.
 */
export function promptTargets(input: TargetsInput): TargetsResult {
  const visible = input.viewport?.visibleMessageIds ?? [];
  if (input.viewport !== null && visible.length === 0 && input.landing === null) {
    // bb has not reported what the pane shows yet (it settles ~120ms after
    // mount). A thread opens at its latest message, so start from there rather
    // than dimming both arrows and then lighting them up.
    return {
      kind: "ready",
      targets: { previous: lastOwnPrompt(input.users), next: null },
    };
  }
  const top = topSequence(input);
  if (top === "needs-replies") return { kind: "needs-replies" };
  if (top === null) return { kind: "ready", targets: NO_TARGETS };
  let previous: OutlineItem | null = null;
  let next: OutlineItem | null = null;
  for (const item of input.users) {
    if (!isOwnPrompt(item)) continue;
    if (item.messageSeq < top) previous = item;
    else if (item.messageSeq > top && next === null) next = item;
  }
  // A reveal that has not settled yet still reports the old viewport's atLatest.
  const pending = input.landing !== null && input.viewport === input.landing.viewport;
  const atLatest = (input.viewport?.atLatest ?? false) && !pending;
  return { kind: "ready", targets: { previous, next: atLatest ? null : next } };
}
