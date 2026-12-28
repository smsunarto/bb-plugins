// Comment identity: the visible header a human reads, and the hidden marker
// the plugin matches on.
//
// Two independent signals on purpose. The marker is the machine contract —
// exact, unambiguous, invisible in rendered markdown. The header is the human
// contract, and doubles as a fallback attribution when an agent drops the
// marker: a body with the header but no marker is still provably ours, just
// flagged as prompt drift.
//
// The header is NOT authoritative for matching. It is ordinary editable text
// that anyone can type into a comment; only the marker is treated as proof.
import { recordedPrioritySchema, type CommentKind, type Priority } from "./types";

export interface Marker {
  rule: string;
  run: string;
  sha: string;
  kind: CommentKind;
  /**
   * The finding's priority, P0 (blocks merge) to P2 (the rest). Inline comments
   * carry it as `priority=<0-2>`; other plugins read that field from the
   * comment body, so its spelling is a public contract. Absent on summaries
   * and on comments posted before priorities existed.
   */
  priority?: Priority;
}

const MARKER_PATTERN = /<!--\s*slopcop:([^<>]*)-->/g;

/** Values are constrained so a rule name can never break out of the marker. */
function sanitize(value: string): string {
  return value.replace(/[^\w.\-/]/g, "_");
}

export function buildMarker(marker: Marker): string {
  const fields = [
    `rule=${sanitize(marker.rule)}`,
    `run=${sanitize(marker.run)}`,
    `sha=${sanitize(marker.sha)}`,
    `kind=${marker.kind}`,
    ...(marker.priority === undefined ? [] : [`priority=${marker.priority}`]),
  ];
  return `<!-- slopcop:${fields.join(" ")} -->`;
}

export function parseMarker(body: string): Marker | null {
  // decorateBody appends the authoritative marker after any quoted comments.
  let match: RegExpMatchArray | undefined;
  for (const candidate of body.matchAll(MARKER_PATTERN)) match = candidate;
  if (!match) return null;
  const fields = new Map<string, string>();
  for (const pair of match[1]!.trim().split(/\s+/)) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    fields.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  const rule = fields.get("rule");
  const run = fields.get("run");
  const kind = fields.get("kind");
  if (
    rule === undefined ||
    run === undefined ||
    (kind !== "summary" && kind !== "inline" && kind !== "reply")
  ) {
    return null;
  }
  const priority = parsePriority(fields.get("priority"));
  return {
    rule,
    run,
    sha: fields.get("sha") ?? "",
    kind,
    ...(priority === undefined ? {} : { priority }),
  };
}

function parsePriority(value: string | undefined): Priority | undefined {
  return value !== undefined && /^[0-3]$/.test(value)
    ? recordedPrioritySchema.parse(Number(value))
    : undefined;
}

/**
 * The summary gets the full banner; inline comments and replies get a compact
 * one-liner. A full banner on each of six inline comments buries the finding
 * that is the actual point of the comment.
 */
export function buildHeader(kind: CommentKind, ruleName: string): string {
  if (kind === "summary") {
    return `🚨 **SLOP COP** 🚨 · \`${ruleName}\``;
  }
  return `🚨 \`slopcop/${ruleName}\` —`;
}

/**
 * Detects our visible header. Deliberately loose about the rule name: a body
 * that says SLOP COP is ours even if the agent mangled the rule slug, and
 * treating it as ours is what turns an unattributable comment into a warning.
 */
/**
 * Drops Antigravity system messages the model repeated in its own text. Gemini
 * does this after a turn that only waits: the last subagent report follows. It
 * often puts the name of the next speaker in front, such as `users`.
 */
export function withoutEchoes(message: string): string {
  return message.replace(
    /(?:(?<=^|-->)[^\S\n]*\p{L}{1,20}\s*)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[\s\S]*?<\/SYSTEM_MESSAGE>/gmu,
    "",
  );
}

export function hasVisibleHeader(body: string): boolean {
  return /🚨\s*(\*\*)?\s*SLOP\s*COP|🚨\s*`?slopcop\//i.test(body);
}

/** Wraps an agent-authored body in the header and marker. */
export function decorateBody(body: string, kind: CommentKind, marker: Marker): string {
  const header = buildHeader(kind, marker.rule);
  const trimmed = body.trim();
  const lead = kind === "summary" ? `${header}\n\n${trimmed}` : `${header} ${trimmed}`;
  return `${lead}\n\n${buildMarker(marker)}`;
}

export type Attribution = "marker" | "header" | "account" | null;

/**
 * How confidently a body can be attributed to a given run. `runId` scopes
 * marker matches so a previous run's comments are never counted as this one's.
 */
export function attributeBody(body: string, runId: string): Attribution {
  const marker = parseMarker(body);
  if (marker !== null) return marker.run === runId ? "marker" : null;
  if (hasVisibleHeader(body)) return "header";
  return null;
}
