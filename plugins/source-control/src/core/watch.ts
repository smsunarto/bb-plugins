/**
 * Pull requests a thread watches, and the work a thread landed. Shapes and
 * pure rules shared by the server (which keeps watches and checks what
 * landed), a host (which may read GitHub for them) and the app (which draws
 * the landed card). Ported from `plugins/code-review/src/shared/{schema,landed}.ts`.
 */
import { parsePullRequestUrl } from "@bb-plugins/review-request/pull-request-url";
import { z } from "zod";

const NAME = "[A-Za-z0-9_.-]+";
const SHA = "[0-9a-fA-F]{7,64}";
const PR_KEY = new RegExp(`^(${NAME})/(${NAME})#(\\d+)$`);
const PR_URL = new RegExp(
  `^(?:https?://)?(?:www\\.)?github\\.com/(${NAME})/(${NAME})/pull/(\\d+)(?:[/?#].*)?$`,
);
const COMMIT_KEY = new RegExp(`^(${NAME})/(${NAME})@(${SHA})$`);
const COMMIT_URL = new RegExp(
  `^(?:https?://)?(?:www\\.)?github\\.com/(${NAME})/(${NAME})/commit/(${SHA})(?:[/?#].*)?$`,
);

/** Enterprise Managed Users add `_<shortcode>`, e.g. `mona-cat_octo`. Never a leading dash. */
export const loginSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, "Not a GitHub login.");

export const prRefSchema = z
  .object({
    owner: z.string().regex(new RegExp(`^${NAME}$`)),
    repo: z.string().regex(new RegExp(`^${NAME}$`)),
    number: z.number().int().positive(),
  })
  .strict();
export type PrRef = z.infer<typeof prRefSchema>;

export const commitRefSchema = z
  .object({
    owner: z.string().regex(new RegExp(`^${NAME}$`)),
    repo: z.string().regex(new RegExp(`^${NAME}$`)),
    sha: z.string().regex(/^[0-9a-f]{7,64}$/),
  })
  .strict();
export type CommitRef = z.infer<typeof commitRefSchema>;

/** `owner/repo#123`. */
export const prKey = (ref: PrRef) => `${ref.owner}/${ref.repo}#${ref.number}`;
/** `owner/repo@sha`. */
export const commitKey = (ref: CommitRef) => `${ref.owner}/${ref.repo}@${ref.sha}`;

/** One pull request, whatever the case of its owner and repository. */
export const sameRef = (a: PrRef, b: PrRef) => prKey(a).toLowerCase() === prKey(b).toLowerCase();

/** Exact identity for deduplication. An abbreviation may have multiple expansions. */
export function sameCommit(a: CommitRef, b: CommitRef): boolean {
  return commitKey(a).toLowerCase() === commitKey(b).toLowerCase();
}

/** Reads `owner/repo#123` or a github.com pull request URL. Null for anything else. */
export function parsePrReference(text: string): PrRef | null {
  const trimmed = text.trim();
  const match = PR_KEY.exec(trimmed) ?? PR_URL.exec(trimmed);
  if (!match) return null;
  const number = Number(match[3]);
  return Number.isSafeInteger(number) && number > 0
    ? { owner: match[1]!, repo: match[2]!, number }
    : null;
}

/**
 * A link to a pull request itself, `https://github.com/o/r/pull/12`, which
 * the Review tab can show. A deep link (`/files`, `/commits/<sha>`, a comment's
 * `#issuecomment-…`, a query) names a place only GitHub shows, so it is null.
 */
export function parsePrLink(href: string): PrRef | null {
  // The grammar other plugins share, so they agree on which links open in Review.
  return parsePullRequestUrl(href);
}

/** A pull request's own page on GitHub. */
export const prUrl = (ref: PrRef) =>
  `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;

/** The server's lookup key for a pull request's Change: `legacyChange` stores it by this. */
export const prLookup = (ref: PrRef) => `pr:${prKey(ref).toLowerCase()}`;

/** Reads `owner/repo@sha` or a github.com commit URL. Null for anything else. */
export function parseCommitReference(text: string): CommitRef | null {
  const trimmed = text.trim();
  const match = COMMIT_KEY.exec(trimmed) ?? COMMIT_URL.exec(trimmed);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, sha: match[3]!.toLowerCase() };
}

export const prStateSchema = z.enum(["open", "merged", "closed"]);
export type PrState = z.infer<typeof prStateSchema>;

export const watchCheckSchema = z
  .object({
    /** `run:<databaseId>` for a check run, `status:<context>` for a commit status. */
    id: z.string(),
    name: z.string(),
    state: z.enum(["success", "failure", "pending", "neutral", "skipped", "cancelled"]),
    detailsUrl: z.string().nullable(),
  })
  .strict();
export type WatchCheck = z.infer<typeof watchCheckSchema>;

export const watchChecksSchema = z
  .object({ headRefOid: z.string(), checks: z.array(watchCheckSchema).max(300) })
  .strict();
export type WatchChecks = z.infer<typeof watchChecksSchema>;

/** One read of a watched pull request. `activity` holds only what others said. */
export const watchReadSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    state: prStateSchema,
    baseRefName: z.string(),
    mergeState: z.string().nullable(),
    checks: watchChecksSchema,
    activity: z.array(z.object({ id: z.string(), line: z.string() }).strict()).max(500),
    /** When GitHub's rate limit runs low, when it resets. */
    pausedUntil: z.number().nullable(),
  })
  .strict();
export type WatchRead = z.infer<typeof watchReadSchema>;

/** GitHub's limits reset within the hour. */
const PAUSE_MAX_MS = 60 * 60_000;
/** The end of a pause GitHub asked for: null when it named no usable time or it is over. */
export const pauseEnd = (until: number | null | undefined, now: number): number | null =>
  typeof until === "number" && Number.isFinite(until) && until > now
    ? Math.min(until, now + PAUSE_MAX_MS)
    : null;

export const checksRunning = (checks: WatchChecks) =>
  checks.checks.some((check) => check.state === "pending");

/** A watch as the thread's composer banner shows it. */
export const prWatchViewSchema = z
  .object({
    ref: prRefSchema,
    account: z.string(),
    url: z.string(),
    title: z.string(),
    state: prStateSchema,
    mergeState: z.string().nullable(),
    checks: watchChecksSchema,
    polledAt: z.string(),
    error: z.string().nullable(),
    ended: z.boolean(),
  })
  .strict();
export type PrWatchView = z.infer<typeof prWatchViewSchema>;

/** The branch a pull request comes from. */
export const prHeadSchema = z
  .object({ branch: z.string().min(1), head: z.string(), headOwner: z.string().min(1) })
  .strict();
export type PrHead = z.infer<typeof prHeadSchema>;

/** Pull requests and commits one landed card lists, each, across all repositories. */
export const MAX_LANDED = 25;

export const landedTargetSchema = z
  .object({
    account: loginSchema,
    prs: z.array(prRefSchema).max(MAX_LANDED),
    commits: z.array(commitRefSchema).max(MAX_LANDED),
  })
  .strict();
export type LandedTarget = z.infer<typeof landedTargetSchema>;

export const landedSchema = z
  .object({
    prs: z.array(
      z
        .object({ ref: prRefSchema, title: z.string(), url: z.string(), state: prStateSchema })
        .strict(),
    ),
    commits: z.array(
      z
        .object({
          /** The full SHA when GitHub resolved it. */
          ref: commitRefSchema,
          /** The repository's default branch. */
          branch: z.string(),
          landed: z.boolean(),
          headline: z.string().nullable(),
          url: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export type Landed = z.infer<typeof landedSchema>;

/** A short reference in a directive may come back expanded by GitHub. */
export function landedCommit(commits: Landed["commits"], ref: CommitRef) {
  const exact = commits.find((commit) => sameCommit(commit.ref, ref));
  if (exact) return exact;
  const prefix = commitKey(ref).toLowerCase();
  const matches = commits.filter((commit) =>
    commitKey(commit.ref).toLowerCase().startsWith(prefix),
  );
  const first = matches[0];
  return first && matches.every((match) => sameCommit(first.ref, match.ref)) ? first : undefined;
}

/** What has not landed yet, one line each. Empty when everything listed has. */
export function notLanded(landed: Landed): string[] {
  return [
    ...landed.prs
      .filter((pr) => pr.state !== "merged")
      .map((pr) => `${prKey(pr.ref)} (${pr.state === "open" ? "open" : "closed without merging"})`),
    ...landed.commits
      .filter((commit) => !commit.landed)
      .map((commit) => `${commitKey(commit.ref)} (not on ${commit.branch})`),
  ];
}

/** Whether a later read can differ: merged and closed pull requests are final. */
export const canStillLand = (landed: Landed) =>
  landed.prs.some((pr) => pr.state === "open") || landed.commits.some((commit) => !commit.landed);

/** The thread title with 🚀 in front while `launched`, and without it otherwise. */
export function launchTitle(title: string, launched: boolean): string {
  const bare = title.replace(/^(?:🚀\s*)+/u, "");
  return launched ? `🚀 ${bare}` : bare;
}

/** The landed card's directive name; `code-review-landed` is the same card from before the cutover. */
export const LANDED_DIRECTIVE = "source-control-landed";
export const LEGACY_LANDED_DIRECTIVE = "code-review-landed";

/** The card's directive. Every value is a validated key, so none needs escaping. */
export function landedDirective({ account, prs, commits }: LandedTarget): string {
  const attributes = [
    prs.length ? `prs="${prs.map(prKey).join(" ")}"` : "",
    commits.length ? `commits="${commits.map(commitKey).join(" ")}"` : "",
    `account="${account}"`,
  ];
  return `::${LANDED_DIRECTIVE}{${attributes.filter(Boolean).join(" ")}}`;
}

const list = <T>(parse: (text: string) => T | null, exact: RegExp) =>
  z
    .string()
    .optional()
    .transform((value, context) => {
      const refs = (value?.split(/\s+/).filter(Boolean) ?? []).map((word) =>
        exact.test(word) ? parse(word) : null,
      );
      if (refs.some((ref) => ref === null) || refs.length > MAX_LANDED) {
        context.addIssue({ code: "custom", message: "Not a list of references." });
        return z.NEVER;
      }
      return refs as T[];
    });

const landedAttributesSchema = z
  .object({
    account: loginSchema.optional(),
    prs: list(parsePrReference, PR_KEY),
    commits: list(parseCommitReference, COMMIT_KEY),
  })
  .strict()
  .refine(({ prs, commits }) => prs.length + commits.length > 0);

/** A landed card's list. An agent that writes the directive by hand names no account. */
export type LandedListed = Pick<LandedTarget, "prs" | "commits"> & { account: string | null };

/** The landed card's target from its directive's untrusted attributes, or null. */
export function parseLandedAttributes(
  attributes: Readonly<Record<string, string>>,
): LandedListed | null {
  const parsed = landedAttributesSchema.safeParse(attributes);
  return parsed.success ? { ...parsed.data, account: parsed.data.account ?? null } : null;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LANDED_LINE = new RegExp(`^::${LANDED_DIRECTIVE}\\{([^{}\\n]*)\\}$`);
const ATTRIBUTE = /([A-Za-z][\w-]*)="([^"]*)"/g;

function nextFence(fence: string | null, mark: string, suffix: string): string | null {
  if (fence === null) return mark[0] === "`" && suffix.includes("`") ? null : mark;
  return mark.startsWith(fence) && /^[ \t]*$/.test(suffix) ? null : fence;
}

/**
 * The landed directive an agent wrote by hand in `reply`: on a line of its
 * own, outside code fences, with no `account` (the tool's own always has
 * one). The last such line, or null. A reply that quotes the syntax in a
 * fence or inside a sentence lists nothing.
 */
export function handWrittenLanded(reply: string): LandedListed | null {
  let fence: string | null = null;
  let found: LandedListed | null = null;
  for (const line of reply.split(/\r?\n/)) {
    const candidate = FENCE.exec(line);
    if (candidate) {
      fence = nextFence(fence, candidate[1]!, line.slice(candidate[0].length));
      continue;
    }
    // Four spaces of indent is a code block too.
    if (fence !== null || /^( {4}| {0,3}\t)/.test(line)) continue;
    const body = LANDED_LINE.exec(line.trim())?.[1];
    if (body === undefined) continue;
    const listed = parseLandedAttributes(
      Object.fromEntries([...body.matchAll(ATTRIBUTE)].map((match) => [match[1]!, match[2]!])),
    );
    if (listed && listed.account === null) found = listed;
  }
  return found;
}
