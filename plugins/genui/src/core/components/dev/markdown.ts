import { parseUrl as webUrl } from "../../kit/fields";
import {
  formatAmount as perfAmount,
  formatBytes,
  formatDelta,
  formatMs,
  formatPercent as formatChange,
} from "../../kit/perf-units";
import type { Value } from "../../language/types";
import { commonDirectory, displayPath } from "../project/test-results";
import {
  MARKDOWN_ROWS,
  escapeProse,
  inline,
  link,
  moreLine,
  paragraphs,
  table,
  type GroupText,
} from "../text";
import {
  formatConditions,
  formatRatio,
  groupRuns,
  readBenchmark,
  runStatusWord,
  unmeasuredCounts,
  type AllRunsReport,
  type Comparison,
  type Context,
  type Run,
} from "./benchmark";
import {
  SEVERITIES,
  countSeverities,
  readFindings,
  severityCount,
  severityLabel,
  sortFindings,
  statusCounts,
  statusSentence,
  verdictHeadline,
  type Severity,
} from "./findings";
import { readWaterfall, type Span } from "./waterfall";

// ---------------------------------------------------------------------------
// Findings

const SEVERITY_DOTS: Record<Severity, string> = {
  critical: "🔴",
  high: "🔴",
  medium: "🟠",
  low: "🔵",
  info: "⚪",
};

/**
 * Findings as `file:line severity title (rule)` lines, most severe first, under a count per severity; a review leads
 * with its verdict and what is open, counts per status, and says where each finding stands.
 */
function findingsMarkdown(items: Value | undefined, title: string): string {
  const read = readFindings(items);
  if (!read.ok) return `_(${read.error})_`;
  const { findings, scale, review } = read.report;
  const counts = countSeverities(findings);
  const summary =
    findings.length === 0
      ? "No findings."
      : SEVERITIES.filter((severity) => counts[severity] > 0)
          .map(
            (severity) =>
              `${SEVERITY_DOTS[severity]} ${severityCount(severity, scale, counts[severity])}`,
          )
          .join(" · ");
  const subject = review?.subject == null ? null : `${review.subject} review`;
  const heading =
    title !== ""
      ? title
      : (subject ?? (findings.length === 1 ? "1 finding" : `${findings.length} findings`));
  const header = `**${heading}** — ${summary}`;
  const verdict = verdictHeadline(read.report);
  const verdictLine =
    verdict === null
      ? ""
      : `${{ good: "🟢", warn: "🟠", bad: "🔴" }[verdict.tone]} **${verdict.text}**`;
  const statuses = statusCounts(findings)
    .map((entry) => entry.text)
    .join(" · ");
  const common = commonDirectory(
    findings.flatMap((item) => (item.file === null ? [] : [item.file])),
  );
  const sorted = sortFindings(findings);
  const lines = sorted.slice(0, MARKDOWN_ROWS).map((item) => {
    const where =
      item.file === null
        ? ""
        : `\`${displayPath(item.file, null, common)}${item.line === null ? "" : `:${item.line}${item.column === null ? "" : `:${item.column}`}`}\` `;
    const url = item.url === null ? null : webUrl(item.url, ["https:", "http:"]);
    const rule =
      item.rule === null ? "" : ` (${url === null ? `\`${item.rule}\`` : link(item.rule, url)})`;
    const status = item.status === null ? "" : ` — _${escapeProse(statusSentence(item))}_`;
    return `- ${where}${severityLabel(item.severity, scale)}: ${escapeProse(item.title)}${rule}${status}`;
  });
  return paragraphs([
    header,
    verdictLine,
    statuses,
    lines.join("\n"),
    moreLine(lines.length, sorted.length, "finding"),
  ]);
}

const VERDICT_DOTS: Record<string, string> = { better: "🟢", worse: "🔴", same: "⚪" };

/** One ranked run: `1. \`cmd\` — 7.8 ms ± 0.75 ms (min … max) · 3.92 ± 0.44 × slower`. */
function runLine(run: Run, rank: number, unit: string): string {
  const spread = run.stddev === null ? "" : ` ± ${perfAmount(run.stddev, unit, 2, run.mean)}`;
  const range =
    run.min === run.max ? "" : ` (${perfAmount(run.min, unit)} … ${perfAmount(run.max, unit)})`;
  const relative = rank === 1 ? "fastest" : `${formatRatio(run.ratio, run.ratioStddev)} × slower`;
  return `${rank}. \`${run.name}\` — ${perfAmount(run.mean, unit)}${spread}${range} · ${relative}${run.failed ? " · exited non-zero" : ""}`;
}

/** Before/after rows as a table with each change and its verdict (rows measured under different conditions say so instead); ranked runs (hyperfine, vitest bench) as numbered lists per group; every run of an experiment as a table per group. */
function benchmarkMarkdown(results: Value | undefined, unit: string | null): string {
  const read = readBenchmark(results, unit);
  if (!read.ok) return `_(${read.error})_`;
  const report = read.report;
  if (report.kind === "all-runs") return allRunsMarkdown(report);
  if (report.kind === "compare") {
    if (report.rows.length === 0) return "**Benchmark** · no results to compare";
    const { better, worse, same } = report.counts;
    const counts = [
      better > 0 ? `${better} ${report.words.better}` : "",
      worse > 0 ? `${worse} ${report.words.worse}` : "",
      same > 0 ? `${same} within noise` : "",
      report.incomparable > 0 ? `${report.incomparable} not comparable (conditions differ)` : "",
      report.geomean === null || Math.abs(1 - report.geomean) < 0.0005
        ? ""
        : `${Math.abs((1 - report.geomean) * 100).toFixed(1)}% ${report.geomean < 1 ? report.words.better : report.words.worse} overall (geometric mean)`,
    ].filter((part) => part !== "");
    const shown = report.rows.slice(0, MARKDOWN_ROWS);
    const withConditions = report.rows.some((row) => row.comparability !== null);
    const amount = (value: number, samples: readonly number[], rowUnit: string | null) =>
      `${perfAmount(value, rowUnit)}${samples.length > 1 ? ` (mean of ${samples.length})` : ""}`;
    const rows = shown.map((row) => {
      const change =
        row.percent === null
          ? formatDelta(row.delta, row.unit)
          : `${formatChange(row.percent)} (${formatDelta(row.delta, row.unit)})`;
      return [
        row.better === "higher" ? `${row.name} (higher is better)` : row.name,
        amount(row.before, row.beforeSamples, row.unit),
        amount(row.after, row.afterSamples, row.unit),
        row.comparable
          ? `${VERDICT_DOTS[row.verdict]} ${change}`
          : `⚠️ not comparable · measured ${change}`,
        ...(withConditions ? [comparisonConditions(row, report.shared)] : []),
      ];
    });
    const shared = formatConditions(report.shared);
    return paragraphs([
      `**Benchmark** · ${counts.join(" · ")}`,
      shared === "" ? "" : `Same conditions for every row: ${shared}`,
      table(["", "Before", "After", "Change", ...(withConditions ? ["Conditions"] : [])], rows),
      moreLine(shown.length, report.rows.length, "row"),
    ]);
  }
  const groups = report.groups.filter((group) => group.runs.length > 0);
  if (groups.length === 0) return "**Benchmark** · no results";
  return paragraphs(
    groups.map((group) => {
      const [fastest, ...slower] = group.runs;
      const lead = slower
        .slice(0, 3)
        .map((run) => `${formatRatio(run.ratio, run.ratioStddev)} × faster than \`${run.name}\``);
      const title = `**${group.name ?? "Benchmark"}** · \`${fastest.name}\` is fastest${lead.length === 0 ? "" : `: ${lead.join(", ")}`}`;
      const shown = group.runs.slice(0, MARKDOWN_ROWS);
      return paragraphs([
        title,
        shown.map((run, index) => runLine(run, index + 1, report.unit)).join("\n"),
        moreLine(shown.length, group.runs.length, "run"),
      ]);
    }),
  );
}

/** One span: indented by depth, its name, status and size for requests, start → end and duration; ◆ on the critical path. */
function spanLine(span: Span, critical: boolean): string {
  const request = span.request;
  const status =
    request === null
      ? ""
      : request.status > 0
        ? ` ${request.status}`
        : ` ${request.failure ?? "failed"}`;
  const size = request === null ? null : (request.transfer ?? request.size);
  const parts = [
    `${formatMs(span.start)} → ${formatMs(span.end)} (${formatMs(span.end - span.start)})`,
    size === null ? "" : formatBytes(size),
    span.detail ?? "",
  ].filter((part) => part !== "");
  return `${"  ".repeat(span.depth)}- ${span.failed ? "🔴 " : ""}\`${span.name}\`${status} · ${parts.join(" · ")}${critical ? " ◆" : ""}`;
}

/** A waterfall as text: the total, failures and critical path, then each span (nested) with its times. */
function waterfallMarkdown(spans: Value | undefined, unit: string | null): string {
  const read = readWaterfall(spans, unit);
  if (!read.ok) return `_(${read.error})_`;
  const data = read.waterfall;
  const counted = data.spans.filter((span) => !span.track);
  const noun = data.source === "har" ? "request" : data.source === "trace" ? "event" : "span";
  if (counted.length === 0) return `**Waterfall** · no ${noun}s`;
  const failed = counted.filter((span) => span.failed).length;
  const header = [
    `**Waterfall** · ${counted.length} ${noun}${counted.length === 1 ? "" : "s"} · ${formatMs(data.total)}`,
    failed > 0 ? `${failed} failed` : "",
    data.critical.length > 0 ? `critical path ${formatMs(data.criticalMs)} (◆)` : "",
    ...data.markers.map((marker) => `${marker.label} ${formatMs(marker.at)}`),
  ].filter((part) => part !== "");
  const onPath = new Set(data.critical);
  const shown = data.spans.slice(0, MARKDOWN_ROWS);
  // Thread rows of a trace count among the rows left out, so the note says rows.
  return paragraphs([
    header.join(" · "),
    shown.map((span) => spanLine(span, onPath.has(span.index))).join("\n"),
    moreLine(shown.length, data.spans.length, "row"),
  ]);
}

/** A before/after row's conditions: what differs, what it varies on purpose, what one side leaves out, then what both share beyond the report's shared conditions. */
function comparisonConditions(row: Comparison, shared: Context): string {
  const comparability = row.comparability;
  if (comparability === null) return "";
  return [
    ...comparability.differing.map(
      (item) => `${item.key} differs: ${item.before} before, ${item.after} after`,
    ),
    ...comparability.varied.map(
      (item) =>
        `${item.key} ${item.before ?? "not recorded"} → ${item.after ?? "not recorded"} (varied on purpose)`,
    ),
    ...comparability.oneSided.map(
      (item) =>
        `${item.key} ${item.before ?? item.after} (${item.before === null ? "after" : "before"} only)`,
    ),
    ...Object.entries(comparability.same)
      .filter(([key]) => !Object.hasOwn(shared, key))
      .map(([key, value]) => `${key} ${value}`),
  ].join(" · ");
}

/** Every run of an experiment: a summary line, the conditions all runs share, then a table per group with ★ on each metric's best and failed runs kept. */
function allRunsMarkdown(report: AllRunsReport): string {
  if (report.runs.length === 0) return "**Benchmark** · no runs";
  const total = report.runs.length;
  const summary = [
    `**Benchmark** · ${total} ${total === 1 ? "run" : "runs"}`,
    report.counts.ok < total ? `${report.counts.ok} measured` : "",
    ...unmeasuredCounts(report.runs).map((entry) => `${entry.count} ${entry.word}`),
    report.varying.length > 0 ? `conditions differ: ${report.varying.join(", ")}` : "",
  ].filter((part) => part !== "");
  const shared = formatConditions(report.shared);
  const metricHeads = report.metrics.map(
    (metric) => `${metric.label} ${metric.better === "higher" ? "↑" : "↓"}`,
  );
  const cohorts = groupRuns(report, report.groupBy);
  let budget = MARKDOWN_ROWS;
  const sections = cohorts.map((cohort) => {
    const conditions = cohort.varying;
    const notes = cohort.runs.some((run) => run.note !== null);
    const shown = cohort.runs.slice(0, Math.max(0, budget));
    budget -= shown.length;
    const rows = shown.map((run) => [
      run.name,
      ...report.metrics.map((metric) => {
        if (run.status !== "ok") return runStatusWord(run);
        if (!Object.hasOwn(run.values, metric.key)) return "—";
        const value = run.values[metric.key];
        const text = perfAmount(value, metric.unit, 4);
        return cohort.best[metric.key] === value ? `**${text}** ★` : text;
      }),
      ...(conditions.length === 0
        ? []
        : [
            conditions
              .flatMap((key) =>
                Object.hasOwn(run.context, key) ? [`${key} ${run.context[key]}`] : [],
              )
              .join(" · "),
          ]),
      ...(notes ? [run.note ?? ""] : []),
    ]);
    const title =
      cohort.key === null
        ? ""
        : `**${cohort.value === null ? `${cohort.key} not recorded` : `${cohort.key}: ${cohort.value}`}** · ${cohort.runs.length} ${cohort.runs.length === 1 ? "run" : "runs"}`;
    return paragraphs([
      title,
      table(
        [
          "Run",
          ...metricHeads,
          ...(conditions.length === 0 ? [] : ["Conditions"]),
          ...(notes ? ["Note"] : []),
        ],
        rows,
      ),
      moreLine(shown.length, cohort.runs.length, "run"),
    ]);
  });
  const unlike = cohorts.some(
    (cohort) => cohort.varying.length > 0 && Object.keys(cohort.best).length > 0,
  );
  return paragraphs([
    summary.join(" · "),
    shared === "" ? "" : `Same conditions for every run: ${shared}`,
    ...sections,
    `↑ higher is better · ↓ lower is better · ★ best of the measured runs${report.groupBy === null ? "" : ` per ${report.groupBy}`}${unlike ? ", among runs whose conditions differ" : ""}`,
  ]);
}

/** How the group's components read as text. */
export const DEV_TEXT: GroupText = {
  markdown: {
    Findings: (_, props, ctx) => findingsMarkdown(props.items, inline(props.title, ctx)),
    Benchmark: (_, props, ctx) =>
      benchmarkMarkdown(props.results, inline(props.unit, ctx).trim() || null),
    Waterfall: (_, props, ctx) =>
      waterfallMarkdown(props.spans, inline(props.unit, ctx).trim() || null),
  },
};
