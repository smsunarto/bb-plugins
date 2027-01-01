// What `Findings` shows: a list
// (`[{severity, title, file?, line?, column?, detail?, fix?, rule?, url?,
// status?, owner?, round?}]`) or a review (`{game? | subject?, verdict,
// findings: [{severity: P0–P3, area, issue, evidence, fix, status?}],
// evidence?, artifacts?}`). Also how they sort and group, a review finding's
// lifecycle (open → fixed by its owner → confirmed by the reviewer, or
// rejected, deferred, won't fix), and the messages "Fix this" and "Fix all"
// send. Pure: no React, no DOM.
import { fieldsOf, listOf, positiveInteger, reportPath, str, type Fields } from "../../kit/fields";
import type { Value } from "../../language/types";

export type Severity = "critical" | "high" | "medium" | "low" | "info";

/** Most severe first. */
export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "info"];

/**
 * How a report names its severities: `risk` (critical, high, medium, low,
 * info) for reviews and security scanners, `lint` (error, warning, note,
 * info) for compilers and linters, `priority` (P0, P1, P2, P3, P4) for
 * reviews that rank by priority.
 */
export type SeverityScale = "risk" | "lint" | "priority";

const LINT_LABELS: Readonly<Record<Severity, string>> = {
  critical: "fatal",
  high: "error",
  medium: "warning",
  low: "note",
  info: "info",
};
const PRIORITY_LABELS: Readonly<Record<Severity, string>> = {
  critical: "P0",
  high: "P1",
  medium: "P2",
  low: "P3",
  info: "P4",
};

/** A severity as the report's tool would say it: `error`, `high`, `P1`… */
export function severityLabel(severity: Severity, scale: SeverityScale): string {
  return scale === "lint"
    ? LINT_LABELS[severity]
    : scale === "priority"
      ? PRIORITY_LABELS[severity]
      : severity;
}

/** `3 errors`, `1 warning`, `2 critical`, `1 info`. */
export function severityCount(severity: Severity, scale: SeverityScale, n: number): string {
  const label = severityLabel(severity, scale);
  const plural = n !== 1 && scale === "lint" && severity !== "info";
  return `${n} ${label}${plural ? "s" : ""}`;
}

export type Fix =
  | { readonly kind: "patch"; readonly patch: string }
  | { readonly kind: "code"; readonly code: string }
  /** A reviewer's proposed fix in prose (a review's `fix`). */
  | { readonly kind: "proposal"; readonly text: string };

/**
 * Where a review finding stands: `open` (the default), `fixed` (its owner says
 * so; the reviewer has not confirmed it), `confirmed` (the reviewer confirmed
 * the fix), `rejected` (the owner disputes it, with counter-evidence),
 * `deferred` (handed to another owner, e.g. a shared kit), `wontfix`.
 */
export type FindingStatus = "open" | "deferred" | "fixed" | "confirmed" | "rejected" | "wontfix";

/** In the order a reader works through them: what needs a fix, what awaits confirmation, what is settled. */
export const STATUSES: readonly FindingStatus[] = [
  "open",
  "deferred",
  "fixed",
  "confirmed",
  "rejected",
  "wontfix",
];

export interface Finding {
  readonly severity: Severity;
  readonly title: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly endLine: number | null;
  readonly endColumn: number | null;
  /** Markdown. */
  readonly detail: string | null;
  readonly fix: Fix | null;
  readonly rule: string | null;
  readonly url: string | null;
  /** The reviewer's evidence for the finding (markdown). */
  readonly evidence: string | null;
  /** The finding's id in its review ("F3", "P1-2"). */
  readonly id: string | null;
  /** Null when the report gives no status: read as open. */
  readonly status: FindingStatus | null;
  /** Who owns the fix (a game owner, "shared shell"). */
  readonly owner: string | null;
  /** Who checked it (the reviewer who confirmed or the owner who rejected). */
  readonly by: string | null;
  /** The review or fix round ("2"). */
  readonly round: string | null;
  /** The revision the fix landed in. */
  readonly revision: string | null;
  /** What happened to it: the counter-evidence of a rejection, the reason of a deferral, the fix's note. */
  readonly note: string | null;
}

export type VerdictKind = "ship" | "fix-required" | "blocked" | "other";

/** A review's own words around its findings. */
export interface Review {
  /** What was reviewed: the game, slice or component. */
  readonly subject: string | null;
  readonly verdict: { readonly kind: VerdictKind; readonly text: string } | null;
  /** The reviewer's evidence for the review as a whole, one entry each. */
  readonly evidence: readonly string[];
  /** Files the review produced or relied on (screenshots, probes). */
  readonly artifacts: readonly string[];
}

export interface FindingsReport {
  readonly scale: SeverityScale;
  readonly findings: readonly Finding[];
  /** List items without a title, left out. */
  readonly ignored: number;
  /** Present when the report is a review with a verdict, subject, evidence or artifacts. */
  readonly review?: Review;
}

export type FindingsResult =
  | { readonly ok: true; readonly report: FindingsReport }
  | { readonly ok: false; readonly error: string };

const SHAPE_HINT = "Findings needs a list of {severity, title} or a review {verdict, findings}";

// ---------------------------------------------------------------------------
// Severity words

const SEVERITY_WORDS: Readonly<Record<string, Severity>> = {
  critical: "critical",
  fatal: "critical",
  blocker: "critical",
  high: "high",
  error: "high",
  err: "high",
  major: "high",
  severe: "high",
  medium: "medium",
  moderate: "medium",
  warning: "medium",
  warn: "medium",
  low: "low",
  minor: "low",
  note: "low",
  hint: "low",
  advice: "low",
  style: "low",
  info: "info",
  information: "info",
  informational: "info",
  none: "info",
  suggestion: "info",
  p0: "critical",
  p1: "high",
  p2: "medium",
  p3: "low",
  p4: "info",
};

/** Words only reviews and scanners use: a list with any of them reads on the risk scale. */
const RISK_WORDS: Record<string, true> = {
  critical: true,
  high: true,
  medium: true,
  low: true,
  moderate: true,
  major: true,
  minor: true,
  blocker: true,
  severe: true,
};

function severityOf(value: Value | undefined): Severity | null {
  if (typeof value === "number") return value >= 2 ? "high" : value === 1 ? "medium" : null;
  const word = str(value)?.trim().toLowerCase();
  return word === undefined ? null : (SEVERITY_WORDS[word] ?? null);
}

/** The words a status takes, lowercased with spaces and underscores as `-` and apostrophes dropped. */
const STATUS_WORDS: Readonly<Record<string, FindingStatus>> = {
  open: "open",
  new: "open",
  todo: "open",
  reopened: "open",
  unresolved: "open",
  "in-progress": "open",
  wip: "open",
  pending: "open",
  fixed: "fixed",
  resolved: "fixed",
  addressed: "fixed",
  done: "fixed",
  "owner-fixed": "fixed",
  "fixed-unconfirmed": "fixed",
  "awaiting-confirmation": "fixed",
  confirmed: "confirmed",
  verified: "confirmed",
  "fix-confirmed": "confirmed",
  closed: "confirmed",
  rejected: "rejected",
  disputed: "rejected",
  invalid: "rejected",
  "not-a-bug": "rejected",
  "false-positive": "rejected",
  deferred: "deferred",
  shared: "deferred",
  "out-of-scope": "deferred",
  "handed-off": "deferred",
  wontfix: "wontfix",
  "wont-fix": "wontfix",
  "accepted-risk": "wontfix",
  ignored: "wontfix",
};

/**
 * A finding's status; a word it doesn't know reads as open (never as
 * settled), and no status at all as null.
 */
function statusOf(value: Value | undefined): FindingStatus | null {
  const word = str(value)
    ?.trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[\s_]+/g, "-");
  return word === undefined ? null : (STATUS_WORDS[word] ?? "open");
}

// ---------------------------------------------------------------------------
// One finding

function finding(fields: Partial<Finding> & { severity: Severity; title: string }): Finding {
  return {
    file: null,
    line: null,
    column: null,
    endLine: null,
    endColumn: null,
    detail: null,
    fix: null,
    rule: null,
    url: null,
    evidence: null,
    id: null,
    status: null,
    owner: null,
    by: null,
    round: null,
    revision: null,
    note: null,
    ...fields,
  };
}

/** A unified patch rather than code: it has hunk or file headers. */
function looksLikePatch(text: string): boolean {
  return (
    /^@@ -\d/m.test(text) ||
    (/^--- /m.test(text) && /^\+\+\+ /m.test(text)) ||
    /^diff --git /m.test(text)
  );
}

/** `src/a.ts:12:3`, `src/a.ts:12` or `src/a.ts(12,3)` → its parts; anything else is all path. */
function splitLocation(raw: string): { file: string; line: number | null; column: number | null } {
  const match = /^(.+?)(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))$/.exec(raw.trim());
  if (match === null || /^[A-Za-z]$/.test(match[1]!))
    return { file: raw.trim(), line: null, column: null };
  const line = Number(match[2] ?? match[4]);
  const column = match[3] ?? match[5];
  return { file: match[1]!, line, column: column === undefined ? null : Number(column) };
}

/** Which scale a severity word reads on: P0–P3 on the priority scale, review words on the risk scale. */
function scaleWord(word: string | null): SeverityScale | null {
  const key = word?.trim().toLowerCase() ?? "";
  if (/^p[0-4]$/.test(key)) return "priority";
  return Object.hasOwn(RISK_WORDS, key) ? "risk" : null;
}

function listFinding(item: Value): { finding: Finding; scale: SeverityScale | null } | null {
  const fields = fieldsOf(item);
  if (fields === null) {
    const title = str(item);
    return title === null
      ? null
      : { finding: finding({ severity: "medium", title: title.trim() }), scale: null };
  }
  const title =
    str(fields.title) ??
    str(fields.issue) ??
    str(fields.message) ??
    str(fields.name) ??
    str(fields.summary);
  if (title === null) return null;
  const word = str(fields.severity) ?? str(fields.level) ?? str(fields.priority);
  const severity = severityOf(fields.severity ?? fields.level ?? fields.priority) ?? "medium";
  const where =
    str(fields.file) ?? str(fields.path) ?? str(fields.filename) ?? str(fields.location);
  const located = where === null ? null : splitLocation(where);
  const fixText = str(fields.fix) ?? str(fields.suggestion);
  const patch = fixText !== null && looksLikePatch(fixText);
  // A review's `fix` is the reviewer's proposal in prose; elsewhere it is code to apply.
  const proposal =
    fixText !== null && !patch && (fields.issue !== undefined || fields.area !== undefined);
  return {
    finding: finding({
      severity,
      title: title.trim(),
      file: located === null ? null : reportPath(located.file),
      line: positiveInteger(fields.line) ?? located?.line ?? null,
      column: positiveInteger(fields.column ?? fields.col) ?? located?.column ?? null,
      endLine: positiveInteger(fields.endLine),
      endColumn: positiveInteger(fields.endColumn),
      detail: str(fields.detail) ?? str(fields.description) ?? str(fields.body),
      fix:
        fixText === null
          ? null
          : proposal
            ? { kind: "proposal", text: fixText.trim() }
            : patch
              ? { kind: "patch", patch: fixText }
              : { kind: "code", code: fixText },
      rule:
        str(fields.rule) ??
        str(fields.area) ??
        str(fields.category) ??
        str(fields.ruleId) ??
        str(fields.check) ??
        str(fields.code),
      url: str(fields.url) ?? str(fields.link) ?? str(fields.docs),
      evidence: str(fields.evidence),
      id: str(fields.id),
      status: statusOf(fields.status ?? fields.state),
      owner: str(fields.owner) ?? str(fields.assignee),
      by:
        str(fields.by) ?? str(fields.confirmedBy) ?? str(fields.verifiedBy) ?? str(fields.reviewer),
      round: str(fields.round),
      revision:
        str(fields.revision) ?? str(fields.commit) ?? str(fields.fixedIn) ?? str(fields.sha),
      note:
        str(fields.note) ??
        str(fields.resolution) ??
        str(fields.reason) ??
        str(fields.counterEvidence),
    }),
    scale: scaleWord(word),
  };
}

function fromList(items: readonly Value[]): FindingsReport {
  const findings: Finding[] = [];
  let ignored = 0;
  let scale: SeverityScale = "lint";
  for (const item of items) {
    const read = listFinding(item);
    if (read === null) {
      ignored++;
      continue;
    }
    findings.push(read.finding);
    // P0–P3 win over risk words, which win over lint words.
    if (read.scale === "priority" || (read.scale === "risk" && scale === "lint"))
      scale = read.scale;
  }
  return { scale, findings, ignored };
}

// ---------------------------------------------------------------------------

/** The findings `value` describes: a list, or a review holding one. */
export function readFindings(value: Value | undefined): FindingsResult {
  if (Array.isArray(value)) {
    if (value.length === 0)
      return { ok: true, report: { scale: "lint", findings: [], ignored: 0 } };
    const report = fromList(value);
    if (report.findings.length === 0)
      return { ok: false, error: "Findings items need a title (and a severity)" };
    return { ok: true, report };
  }
  const object = fieldsOf(value);
  if (object === null) return { ok: false, error: SHAPE_HINT };
  const review = reviewOf(object);
  for (const key of ["findings", "items", "issues"]) {
    const items = object[key];
    if (!Array.isArray(items)) continue;
    const read = readFindings(items);
    return !read.ok || review === null ? read : { ok: true, report: { ...read.report, review } };
  }
  // A verdict without findings: a clean review.
  if (review?.verdict != null)
    return { ok: true, report: { scale: "lint", findings: [], ignored: 0, review } };
  return { ok: false, error: SHAPE_HINT };
}

// ---------------------------------------------------------------------------
// Reviews and their lifecycle

const VERDICT_WORDS: Readonly<Record<string, VerdictKind>> = {
  ship: "ship",
  "ship-it": "ship",
  approve: "ship",
  approved: "ship",
  pass: "ship",
  passed: "ship",
  lgtm: "ship",
  "fix-required": "fix-required",
  "fixes-required": "fix-required",
  "changes-requested": "fix-required",
  "request-changes": "fix-required",
  "needs-work": "fix-required",
  "needs-fixes": "fix-required",
  block: "blocked",
  blocked: "blocked",
  blocker: "blocked",
  "do-not-ship": "blocked",
  "no-ship": "blocked",
  reject: "blocked",
  rejected: "blocked",
  fail: "blocked",
  failed: "blocked",
};

/** Evidence and artifacts as one line each: strings, or objects naming a path, URL or text. */
function textList(value: Value | undefined): string[] {
  const items = typeof value === "string" ? [value] : listOf(value);
  return items.flatMap((item) => {
    const fields = fieldsOf(item);
    const text =
      fields === null
        ? str(item)
        : (str(fields.path) ??
          str(fields.file) ??
          str(fields.url) ??
          str(fields.text) ??
          str(fields.description) ??
          str(fields.name));
    return text === null ? [] : [text.trim()];
  });
}

function reviewOf(object: Fields): Review | null {
  const verdictText = str(object.verdict)?.trim() ?? null;
  const subject =
    str(object.game) ??
    str(object.subject) ??
    str(object.slice) ??
    str(object.component) ??
    str(object.target);
  const evidence = textList(object.evidence);
  const artifacts = textList(object.artifacts);
  if (verdictText === null && subject === null && evidence.length === 0 && artifacts.length === 0)
    return null;
  const word = verdictText?.toLowerCase().replace(/[\s_]+/g, "-");
  return {
    subject: subject?.trim() ?? null,
    verdict:
      verdictText === null ? null : { kind: VERDICT_WORDS[word!] ?? "other", text: verdictText },
    evidence,
    artifacts,
  };
}

/** Whether a finding still needs a fix: open (or without a status) or deferred to another owner. */
export function needsFix(item: Finding): boolean {
  return item.status === null || item.status === "open" || item.status === "deferred";
}

/** Settled: the fix confirmed, the finding rejected, or not to be fixed. A fix only its owner reports is not. */
export function isResolved(item: Finding): boolean {
  return item.status === "confirmed" || item.status === "rejected" || item.status === "wontfix";
}

/** Whether any finding carries a status: only then does the lifecycle show. */
export function hasLifecycle(findings: readonly Finding[]): boolean {
  return findings.some((item) => item.status !== null);
}

export interface StatusCount {
  readonly status: FindingStatus;
  readonly count: number;
  /** `4 open`, `2 fixed, awaiting confirmation`, `1 deferred to shared shell`. */
  readonly text: string;
}

/** The findings per status, in STATUSES order, for the statuses present; empty without a lifecycle. */
export function statusCounts(findings: readonly Finding[]): StatusCount[] {
  if (!hasLifecycle(findings)) return [];
  return STATUSES.flatMap((status) => {
    const items = findings.filter((item) => (item.status ?? "open") === status);
    if (items.length === 0) return [];
    const n = items.length;
    const owners = new Set(items.map((item) => item.owner));
    const owner = owners.size === 1 ? (items[0]?.owner ?? null) : null;
    const words: Record<FindingStatus, string> = {
      open: "open",
      deferred: owner === null ? "deferred" : `deferred to ${owner}`,
      fixed: "fixed, awaiting confirmation",
      confirmed: "confirmed",
      rejected: "rejected",
      wontfix: "won't fix",
    };
    return [{ status, count: n, text: `${n} ${words[status]}` }];
  });
}

export type VerdictTone = "good" | "warn" | "bad";

/**
 * The review's verdict with what is still open: `Fix required: 2 P1, 1 P2
 * open`, `Ship: 5 P2 open`, `Fix required: nothing open · 2 awaiting
 * confirmation`. Its tone follows what is open, not the verdict's word: a
 * "ship" with an open P1 reads bad. Null without a verdict.
 */
export function verdictHeadline(
  report: FindingsReport,
): { text: string; tone: VerdictTone } | null {
  const verdict = report.review?.verdict;
  if (verdict == null) return null;
  const labels: Record<VerdictKind, string> = {
    ship: "Ship",
    "fix-required": "Fix required",
    blocked: "Blocked",
    other: "",
  };
  const label =
    labels[verdict.kind] ||
    verdict.text.replace(/[-_]+/g, " ").replace(/^./, (first) => first.toUpperCase());
  const open = report.findings.filter(needsFix);
  const counts = countSeverities(open);
  const awaiting = report.findings.filter((item) => item.status === "fixed").length;
  const openText =
    open.length === 0
      ? "nothing open"
      : `${SEVERITIES.filter((severity) => counts[severity] > 0)
          .map((severity) => severityCount(severity, report.scale, counts[severity]))
          .join(", ")} open`;
  const text = `${label}: ${openText}${awaiting === 0 ? "" : ` · ${awaiting} awaiting confirmation`}`;
  const tone: VerdictTone =
    counts.critical + counts.high > 0 ? "bad" : open.length + awaiting > 0 ? "warn" : "good";
  return { text, tone };
}

/** Where one finding stands, in a sentence: `Fixed by Coil owner in a1b2c3d; not yet confirmed by the reviewer · round 2`. */
export function statusSentence(item: Finding): string {
  const revision = item.revision === null ? "" : ` in ${item.revision}`;
  const checker = item.by ?? item.owner;
  const sentences: Record<FindingStatus, string> = {
    open: item.owner === null ? "Open" : `Open, owned by ${item.owner}`,
    deferred: `Deferred to ${item.owner ?? "another owner"}`,
    fixed: `Fixed by ${item.owner ?? "its owner"}${revision}; not yet confirmed by the reviewer`,
    confirmed: `Fix confirmed by ${item.by ?? "the reviewer"}${revision}`,
    rejected: `Rejected by ${checker ?? "its owner"}`,
    wontfix: `Won't fix${checker === null ? "" : ` (${checker})`}`,
  };
  const round =
    item.round === null
      ? ""
      : ` · ${/^\d+$/.test(item.round) ? `round ${item.round}` : item.round}`;
  return `${sentences[item.status ?? "open"]}${round}`;
}

// ---------------------------------------------------------------------------
// Order and groups

export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

/** What needs a fix first, then fixes awaiting confirmation, then settled findings. */
function lifecycleRank(item: Finding): number {
  if (needsFix(item)) return 0;
  return isResolved(item) ? 2 : 1;
}

/** Unresolved first (where findings carry statuses), then most severe, then by file and position; the given order breaks ties. */
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return findings
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        lifecycleRank(a.item) - lifecycleRank(b.item) ||
        severityRank(a.item.severity) - severityRank(b.item.severity) ||
        (a.item.file ?? "\uffff").localeCompare(b.item.file ?? "\uffff") ||
        (a.item.line ?? 0) - (b.item.line ?? 0) ||
        (a.item.column ?? 0) - (b.item.column ?? 0) ||
        a.index - b.index,
    )
    .map(({ item }) => item);
}

export type SeverityCounts = Readonly<Record<Severity, number>>;

export function countSeverities(findings: readonly Finding[]): SeverityCounts {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const item of findings) counts[item.severity]++;
  return counts;
}

export interface FindingGroup {
  /** The file, area or severity the group gathers; `file` and `area` null for findings without one. */
  readonly key: string;
  readonly file: string | null;
  /** Set when grouped by area (a review's area, a rule's category). */
  readonly area: string | null;
  readonly severity: Severity | null;
  readonly findings: readonly Finding[];
  readonly counts: SeverityCounts;
}

/** Groups by `keyOf` ("" for none): the most severe groups first (then the most findings), the keyless group last. */
function groupByKey(
  findings: readonly Finding[],
  keyOf: (item: Finding) => string,
  area: boolean,
): FindingGroup[] {
  const groups = new Map<string, Finding[]>();
  for (const item of findings) {
    const key = keyOf(item);
    let group = groups.get(key);
    if (group === undefined) groups.set(key, (group = []));
    group.push(item);
  }
  return [...groups]
    .map(([key, items]) => {
      const sorted = sortFindings(items);
      const name = key === "" ? null : key;
      return {
        key,
        file: area ? null : name,
        area: area ? name : null,
        severity: null,
        findings: sorted,
        counts: countSeverities(sorted),
      };
    })
    .sort((a, b) => {
      for (const severity of SEVERITIES) {
        const difference = b.counts[severity] - a.counts[severity];
        if (difference !== 0) return difference;
      }
      if ((a.key === "") !== (b.key === "")) return a.key === "" ? 1 : -1;
      return a.key.localeCompare(b.key);
    });
}

/** By file: the files with the most severe findings first (then the most findings), each file's findings most severe first, then by position. */
export function groupByFile(findings: readonly Finding[]): FindingGroup[] {
  return groupByKey(findings, (item) => item.file ?? "", false);
}

/** By area (a review's `area`, else the rule), ordered like groupByFile: for reviews whose findings name no file. */
export function groupByArea(findings: readonly Finding[]): FindingGroup[] {
  return groupByKey(findings, (item) => item.rule ?? "", true);
}

/** By severity, most severe first, each by file and position. */
export function groupBySeverity(findings: readonly Finding[]): FindingGroup[] {
  const sorted = sortFindings(findings);
  return SEVERITIES.flatMap((severity) => {
    const items = sorted.filter((item) => item.severity === severity);
    return items.length === 0
      ? []
      : [
          {
            key: severity,
            file: null,
            area: null,
            severity,
            findings: items,
            counts: countSeverities(items),
          },
        ];
  });
}

// ---------------------------------------------------------------------------
// Messages

/** `data/src/a.ts:12`, `data/src/a.ts` or "" without a file. */
export function findingLocation(item: Finding, path: string | null = item.file): string {
  if (path === null) return "";
  return item.line === null ? path : `${path}:${item.line}`;
}

/** What "Fix this" sends: `Fix <title> (<rule>) at <file>:<line>`, saying so when the finding was deferred to another owner. */
export function fixThisMessage(item: Finding, path: string | null = item.file): string {
  const title = item.title.replace(/\.\s*$/, "");
  const rule = item.rule === null ? "" : ` (${item.rule})`;
  const where = findingLocation(item, path);
  const deferred =
    item.status === "deferred" ? ` — deferred to ${item.owner ?? "another owner"}` : "";
  return `Fix ${title}${rule}${where === "" ? "" : ` at ${where}`}${deferred}`;
}

/** Findings listed in a "Fix all" message before "… and N more". */
const FIX_ALL_LINES = 40;

/**
 * What "Fix all N" sends: the count per severity, then one line per finding
 * (most severe first), cut after FIX_ALL_LINES. Findings with a status are
 * called open, and `subject` names the review they come from.
 */
export function fixAllMessage(
  findings: readonly Finding[],
  scale: SeverityScale,
  path: (item: Finding) => string | null = (item) => item.file,
  subject: string | null = null,
): string {
  const sorted = sortFindings(findings);
  const counts = countSeverities(sorted);
  const breakdown = SEVERITIES.filter((severity) => counts[severity] > 0)
    .map((severity) => severityCount(severity, scale, counts[severity]))
    .join(", ");
  const lines = sorted.slice(0, FIX_ALL_LINES).map((item) => {
    const where = findingLocation(item, path(item));
    const rule = item.rule === null ? "" : ` (${item.rule})`;
    const deferred =
      item.status === "deferred" ? ` — deferred to ${item.owner ?? "another owner"}` : "";
    return `- ${where === "" ? "" : `${where} `}${severityLabel(item.severity, scale)}: ${item.title}${rule}${deferred}`;
  });
  const more = sorted.length - lines.length;
  const open = hasLifecycle(sorted) ? "open " : "";
  const source = subject === null ? "" : ` from the ${subject} review`;
  return [
    `Fix all ${sorted.length} ${open}${sorted.length === 1 ? "finding" : "findings"}${source} (${breakdown}):`,
    ...lines,
    ...(more > 0 ? [`… and ${more} more`] : []),
  ].join("\n");
}
