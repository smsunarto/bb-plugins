import { listOf as list } from "../../kit/fields";
import type { UiNode, Value } from "../../language/types";
import {
  MARKDOWN_ROWS,
  fence,
  inline,
  link,
  moreLine,
  paragraphs,
  plainMarkdown,
  table,
  type GroupText,
  type MarkdownContext,
  type Props,
} from "../text";
import {
  CHANGE_LABEL,
  changeTotals,
  parseChangesTarget,
  parseCommitLimit,
  parsePathFilter,
  parseThreadIds,
  projectRequestKey,
  relativeTime,
  scopeLabel,
  type ChangesView,
  type CommitsView,
  type Parsed,
  type ProjectRequest,
  type ThreadsView,
} from "./project";
import { parsePullRequestRef } from "./sourceControl";
import {
  commonDirectory,
  displayPath,
  formatDuration,
  readTestRun,
  stripAnsi,
} from "./test-results";
import { previewText, threadActivityLabel } from "./thread-activity";

/** Local (bb-plugins): a retired `PullRequest(refs)` as links; Source Control's card shows their status. */
function pullRequestLinks(refs: Value | undefined, ctx: MarkdownContext): string {
  const links = list(refs).map((ref) => {
    const text = inline(ref, ctx);
    const pr = parsePullRequestRef(text);
    return pr === null
      ? text.replace(/[\\`*_[\]<>]/g, "\\$&")
      : link(`${pr.owner}/${pr.repo}#${pr.number}`, new URL(pr.url));
  });
  if (links.length === 0) return "**Pull request:** see this thread's Source Control card";
  if (links.length === 1) return `**Pull request:** ${links[0]}`;
  return `**Pull requests**\n${links.map((entry) => `- ${entry}`).join("\n")}`;
}

/** Each Project component's name, and what it says without an answer from BB (plain toMarkdown, no thread). */
const UNANSWERED: Record<string, { readonly title: string; readonly unanswered: string }> = {
  Changes: {
    title: "Changes",
    unanswered: "_The changes in this thread's checkout: open the reply in BB to see them._",
  },
  Commits: {
    title: "Commits",
    unanswered: "_This branch's commits: open the reply in BB to see them._",
  },
  Threads: { title: "Threads", unanswered: "_Thread status: open the reply in BB to see it._" },
};

function projectMarkdown(node: UiNode, ctx: MarkdownContext): string {
  const props: Readonly<Record<string, Value>> = node.props;
  const request = REQUESTS[node.type]?.(props);
  if (request === undefined) return "";
  if (!request.ok) return `_(error: ${request.error})_`;
  const text = UNANSWERED[node.type];
  if (text === undefined) return "";
  const answer = ctx.projectAnswers.get(projectRequestKey(request.value));
  if (answer === undefined) return text.unanswered;
  if (!answer.ok) return `**${text.title}** · _${answer.message}_`;
  if ("scope" in answer) return changesMarkdown(answer);
  if ("commits" in answer) {
    const limit = parseCommitLimit(props.limit);
    return commitsMarkdown(answer, limit.ok ? limit.value : null);
  }
  // Environments and Plugins render through their own cases in block().
  if ("environments" in answer || "plugins" in answer) return "";
  return threadsMarkdown(answer);
}

function changesMarkdown(view: ChangesView): string {
  const totals = changeTotals(view.files);
  const filter =
    view.filter === null
      ? ""
      : ` · paths: ${view.filter.join(", ")} (${totals.files} of ${view.totalFiles} files)`;
  const summary =
    totals.files === 0
      ? "no changes"
      : `${totals.files} file${totals.files === 1 ? "" : "s"}, +${totals.additions} −${totals.deletions}`;
  const header = `**Changes** · ${scopeLabel(view.scope)} · ${summary}${filter}`;
  if (totals.files === 0) return header;
  const rows = view.files.slice(0, MARKDOWN_ROWS).map((file) => {
    const counted = file.diff !== "binary";
    const kind = `${CHANGE_LABEL[file.kind]}${file.untracked ? ", untracked" : ""}${counted ? "" : ", binary"}`;
    const from = file.previousPath === null ? "" : ` (from \`${file.previousPath}\`)`;
    return [
      `\`${file.path}\`${from}`,
      kind,
      counted ? `+${file.additions}` : "—",
      counted ? `−${file.deletions}` : "—",
    ];
  });
  return paragraphs([
    header,
    table(["File", "Change", "+", "−"], rows),
    moreLine(rows.length, view.files.length, "file"),
    view.listTruncated ? "_BB listed only part of the changed files._" : "",
  ]);
}

function commitsMarkdown(view: CommitsView, limit: number | null): string {
  const where =
    view.onBase || view.ahead === null
      ? (view.branch ?? "detached HEAD")
      : `${view.branch ?? "detached HEAD"} · ${view.ahead} ahead, ${view.behind} behind ${view.base}`;
  const header = `**Commits** · ${where}`;
  if (view.onBase) return `${header} · _this is the default branch: no branch commits_`;
  if (view.commits.length === 0) return `${header} · no commits since ${view.base}`;
  const shown = view.commits.slice(0, limit ?? MARKDOWN_ROWS);
  const lines = shown.map(
    (commit) =>
      `- \`${commit.shortSha}\` ${commit.subject} — ${commit.author}, ${relativeTime(commit.authoredAt, view.takenAt)}`,
  );
  return paragraphs([
    header,
    lines.join("\n"),
    moreLine(shown.length, view.commits.length, "commit"),
  ]);
}

function threadsMarkdown(view: ThreadsView): string {
  const header =
    view.mode === "subthreads"
      ? `**Subthreads** (${view.threads.length}${view.truncated ? "+" : ""})`
      : "**Threads**";
  if (view.threads.length === 0) return `${header} · none`;
  const shown = view.threads.slice(0, MARKDOWN_ROWS);
  const lines = shown.map((thread) => {
    if (!thread.found) return `- \`${thread.id}\` — not found`;
    const agent = [
      thread.provider.name ?? thread.provider.id,
      thread.model,
      thread.reasoning === null ? null : `${thread.reasoning} reasoning`,
    ]
      .filter((part) => part !== null)
      .join(", ");
    // `@thread:` is BB's project-aware link: it opens the thread in its own project.
    const project =
      thread.project === null ? "" : ` · in ${thread.project.name ?? "another project"}`;
    const row = [
      `- **${thread.title}** (@thread:${thread.id})${project} — ${threadActivityLabel(thread)} · ${agent} · ${relativeTime(thread.updatedAt, view.fetchedAt)}`,
    ];
    const pending = thread.pending;
    if (pending !== null) {
      const asked =
        pending.text === null
          ? ""
          : pending.code && !pending.text.includes("`")
            ? `: \`${pending.text}\``
            : `: ${plainMarkdown(pending.text)}`;
      const options =
        pending.options.length === 0 ? "" : ` (${pending.options.map(plainMarkdown).join(" / ")})`;
      row.push(
        `  - Needs you: ${pending.action}${asked}${options}${pending.more > 0 ? ` · ${pending.more} more waiting` : ""}`,
      );
    }
    if (thread.lastMessage !== null)
      row.push(`  - Latest message: ${plainMarkdown(previewText(thread.lastMessage.text))}`);
    return row.join("\n");
  });
  return paragraphs([
    header,
    lines.join("\n"),
    moreLine(shown.length, view.threads.length, "thread"),
  ]);
}

/** Failures a Tests rendering lists, and the lines and characters of each message it keeps. */
const TEST_FAILURES = 20;

const TEST_MESSAGE_LINES = 12;

const TEST_MESSAGE_CHARS = 1_500;

/** A test run: a summary line, then each failure with where it is and its message (ANSI codes stripped), first lines only. */
function testsMarkdown(results: Value | undefined, title: string): string {
  const read = readTestRun(results);
  if (!read.ok) return `_(${read.error})_`;
  const { tests, counts, ms } = read.run;
  const dots = [
    counts.failed > 0 ? `🔴 ${counts.failed} failed` : "",
    counts.passed > 0 ? `🟢 ${counts.passed} passed` : "",
    counts.skipped > 0 ? `⚪ ${counts.skipped} skipped` : "",
  ].filter((part) => part !== "");
  const summary =
    tests.length === 0
      ? "No tests ran."
      : [...dots, ms === null ? "" : formatDuration(ms)].filter((part) => part !== "").join(" · ");
  const failures = tests.filter((test) => test.status === "failed");
  const common = commonDirectory(tests.flatMap((test) => (test.file === null ? [] : [test.file])));
  const items = failures.slice(0, TEST_FAILURES).map((test, index) => {
    const where =
      test.file === null
        ? ""
        : ` — \`${displayPath(test.file, null, common)}${test.line === null ? "" : `:${test.line}`}\``;
    const head = `${index + 1}. **${test.name.replace(/[*_`[\]\\]/g, "\\$&")}**${test.detail === null ? "" : ` (${test.detail})`}${where}`;
    if (test.message === null) return head;
    const lines = stripAnsi(test.message).replace(/\s+$/, "").split("\n");
    let kept = lines.slice(0, TEST_MESSAGE_LINES).join("\n");
    if (kept.length > TEST_MESSAGE_CHARS) kept = `${kept.slice(0, TEST_MESSAGE_CHARS)}…`;
    else if (lines.length > TEST_MESSAGE_LINES) kept += "\n…";
    return `${head}\n${fence(kept, "").replace(/^/gm, "   ")}`;
  });
  const rest = failures.length - items.length;
  return paragraphs([
    title === "" ? summary : `**${title}** — ${summary}`,
    items.length === 0 ? "" : `Failures:\n${items.join("\n")}`,
    rest > 0 ? `…and ${rest} more ${rest === 1 ? "failure" : "failures"}` : "",
  ]);
}

/** Lines of pretty-printed JSON a Json rendering keeps. */
const JSON_LINES = 60;

/** A value as a pretty-printed json fence, cut at JSON_LINES with a note of how much was left out. */
function jsonMarkdown(value: Value, label: string): string {
  const lines = (JSON.stringify(value, null, 2) ?? "null").split("\n");
  const kept = lines.length > JSON_LINES ? [...lines.slice(0, JSON_LINES), "…"] : lines;
  return paragraphs([
    label === "" ? "" : `**${label}**`,
    fence(kept.join("\n"), "json"),
    lines.length > JSON_LINES ? `_(first ${JSON_LINES} of ${lines.length} lines)_` : "",
  ]);
}

/** The BB read each component needs. */
const REQUESTS: Partial<Record<UiNode["type"], (props: Props) => Parsed<ProjectRequest>>> = {
  Changes: ({ target: written, paths: filter }) => {
    const target = parseChangesTarget(written);
    if (!target.ok) return target;
    const paths = parsePathFilter(filter);
    if (!paths.ok) return paths;
    return { ok: true, value: { kind: "changes", target: target.value, paths: paths.value } };
  },
  Commits: () => ({ ok: true, value: { kind: "commits" } }),
  Threads: ({ ids: written }) => {
    const ids = parseThreadIds(written);
    return ids.ok ? { ok: true, value: { kind: "threads", ids: ids.value } } : ids;
  },
};

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const PROJECT_TEXT: GroupText = {
  markdown: {
    Changes: (node, _, ctx) => projectMarkdown(node, ctx),
    Commits: (node, _, ctx) => projectMarkdown(node, ctx),
    PullRequest: (_, props, ctx) => pullRequestLinks(props.refs, ctx),
    Threads: (node, _, ctx) => projectMarkdown(node, ctx),
    Tests: (_, props, ctx) => testsMarkdown(props.results, inline(props.title, ctx)),
    Json: (_, props, ctx) => jsonMarkdown(props.value ?? null, inline(props.label, ctx)),
  },
  shows: {
    Changes: { request: REQUESTS.Changes },
    Commits: { request: REQUESTS.Commits },
    Threads: { request: REQUESTS.Threads },
  },
};
