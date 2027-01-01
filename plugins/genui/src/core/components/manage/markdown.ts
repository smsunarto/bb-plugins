import { parseUrl as webUrl } from "../../kit/fields";
import type { Value } from "../../language/types";
import {
  PR_STATE_LABEL,
  projectRequestKey,
  relativeTime,
  threadStatusLabel,
} from "../project/project";
import { forgeReadAt, noPullLabel } from "../project/sourceControl";
import {
  MARKDOWN_ROWS,
  link,
  moreLine,
  paragraphs,
  table,
  type GroupText,
  type MarkdownContext,
} from "../text";
import {
  estimateTask,
  estimateTotals,
  estimateUnit,
  formatAmount,
  formatQuantity,
  formatWithUnit,
  initialChecks,
  joinAnd,
  leaderMargin,
  planTotal,
  rankOptions,
  readDecision,
  readEstimate,
  readPlan,
  round,
} from "./decisions";
import {
  LIFE_LABEL,
  aheadBehindLabel,
  defaultEnvironments,
  environmentTitle,
  kindLabel,
  liveThreads,
  threadSummary,
  uncommittedLabel,
  type EnvironmentInfo,
} from "./environments";
import {
  HEALTH_LABEL,
  ROADMAP_STATUS_LABEL,
  cardLate,
  formatDay,
  formatDays,
  formatRange,
  healthSummary,
  itemDays,
  localDay,
  readBoard,
  readRoadmap,
  readStatus,
  relativeDue,
  type BoardCard,
  type Health,
  type RoadmapStatus,
} from "./tracking";

const RISK_TEXT: Record<string, string> = {
  low: "low risk",
  medium: "medium risk",
  high: "**high risk**",
};

/** A Plan as a numbered list: each step with its risk and estimate, detail and files below; the total and the Approve choice. */
function planMarkdown(value: Value | undefined): string {
  const { steps, error } = readPlan(value);
  if (error !== null) return `_(${error})_`;
  if (steps.length === 0) return "**Plan** · no steps";
  const { total, unparsed, mixed } = planTotal(steps, initialChecks(steps));
  const size =
    total === null
      ? ""
      : ` · ${formatQuantity(total)}${unparsed > 0 ? ` + ${unparsed} unsized` : ""}${steps.some((step) => step.optional) ? " without optional steps" : ""}`;
  const lines = steps.slice(0, MARKDOWN_ROWS).flatMap((step, index) => {
    const meta = [
      step.risk === null ? "" : RISK_TEXT[step.risk],
      step.estimate === null
        ? ""
        : step.amount === null
          ? step.estimate
          : formatQuantity(step.amount),
    ]
      .filter((part) => part !== "")
      .join(" · ");
    const item = [
      `${index + 1}. ${step.optional ? "_(optional)_ " : ""}${step.title}${meta === "" ? "" : ` · ${meta}`}`,
    ];
    if (step.detail !== null) item.push(`   ${step.detail.replace(/\s*\r?\n\s*/g, " ")}`);
    if (step.files.length > 0)
      item.push(
        `   ${step.files.map((file) => `\`${file.path}${file.line === null ? "" : `:${file.line}`}\``).join(" ")}`,
      );
    return item;
  });
  return paragraphs([
    `**Plan** · ${steps.length} ${steps.length === 1 ? "step" : "steps"}${size}${mixed ? " · estimates mix points and time" : ""}`,
    lines.join("\n"),
    moreLine(Math.min(steps.length, MARKDOWN_ROWS), steps.length, "step"),
    "Options: Approve",
  ]);
}

/** A Decision as its verdict, the score matrix with weights and weighted scores (spec weights), pros and cons, and the options to send. */
function decisionMarkdown(options: Value | undefined, criteria: Value | undefined): string {
  const read = readDecision(options, criteria);
  if (!read.ok) return `_(${read.error})_`;
  const model = read.model;
  if (model.options.length === 0) return "**Decision** · no options";
  const weights = model.criteria.map((criterion) => criterion.weight);
  const ranked = rankOptions(model, weights);
  const lead = leaderMargin(ranked);
  const score = (total: number) => String(round(total, 2));
  const top = ranked[0];
  const leader = model.options[top.index].name;
  const verdict =
    lead !== null && lead.tied.length > 0
      ? `${joinAnd([leader, ...lead.tied.map((index) => model.options[index].name)])} are tied at ${score(top.total)} of ${model.scale}`
      : `${leader} leads with ${score(top.total)} of ${model.scale}${ranked.length > 1 ? `, ${score(lead?.margin ?? 0)} ahead of ${model.options[ranked[1].index].name}` : ""}`;
  const rows: Value[] = [
    ...model.criteria.map((criterion, index): Value => [
      criterion.name,
      formatAmount(criterion.weight),
      ...model.options.map((option) =>
        option.scores[index] === null ? "—" : formatAmount(option.scores[index] ?? 0),
      ),
    ]),
    [
      "**Weighted score**",
      "",
      ...model.options.map((_, index) => {
        const entry = ranked.find((candidate) => candidate.index === index);
        return entry === undefined
          ? ""
          : index === top.index
            ? `**${score(entry.total)}**`
            : score(entry.total);
      }),
    ],
  ];
  const notes = model.options.flatMap((option) => {
    const parts = [
      ...option.pros.map((pro) => `+ ${pro}`),
      ...option.cons.map((con) => `− ${con}`),
      ...(option.note === null ? [] : [option.note]),
    ];
    return parts.length === 0 ? [] : [`- **${option.name}**: ${parts.join("; ")}`];
  });
  return paragraphs([
    `**Decision** · ${verdict}`,
    table(["Criterion", "Weight", ...model.options.map((option) => option.name)], rows),
    notes.join("\n"),
    model.issues.map((issue) => `_${issue}_`).join("\n"),
    `Options: ${ranked.map((entry) => `Go with ${model.options[entry.index].name}`).join(" · ")}`,
  ]);
}

/** An Estimate as its totals line (PERT mean, P50/P80/P90, range) and a table of the tasks; invalid rows say why. */
function estimateMarkdown(value: Value | undefined, unitValue: Value | undefined): string {
  const read = readEstimate(value);
  if (read.error !== null) return `_(${read.error})_`;
  if (read.tasks.length === 0) return "**Estimate** · no tasks";
  const unit = estimateUnit(unitValue);
  const estimates = read.tasks.map(estimateTask);
  const totals = estimateTotals(estimates);
  const amount = (number: number | null) => (number === null ? "—" : formatAmount(number));
  const summary =
    totals.count === 0
      ? "no task has a usable low and high"
      : [
          `expected **${formatWithUnit(totals.mean, unit)}**`,
          `P50 ${formatWithUnit(totals.p50, unit)}`,
          `P80 ${formatWithUnit(totals.p80, unit)}`,
          `P90 ${formatWithUnit(totals.p90, unit)}`,
          `range ${formatAmount(totals.low)}–${formatWithUnit(totals.high, unit)}`,
        ].join(" · ");
  const shown = estimates.slice(0, MARKDOWN_ROWS);
  return paragraphs([
    `**Estimate** · ${read.tasks.length} ${read.tasks.length === 1 ? "task" : "tasks"} · ${summary}`,
    table(
      ["Task", `Low (${unit})`, "Likely", "High", "PERT mean"],
      shown.map((estimate): Value => [
        estimate.task.title,
        amount(estimate.task.low),
        estimate.task.likely === null && estimate.error === null
          ? `(${amount(estimate.likely)})`
          : amount(estimate.task.likely),
        amount(estimate.task.high),
        estimate.error === null ? formatAmount(estimate.mean) : `⚠ not counted: ${estimate.error}`,
      ]),
    ),
    moreLine(shown.length, estimates.length, "task"),
  ]);
}

// ── Environments ────────────────────────────────────────────────────────────

/** Thread lines an environment lists under it in markdown. */
const ENVIRONMENT_THREAD_LINES = 3;

/** The project's environments as BB answered (the default view: those with live threads), each with its git line and threads. */
function environmentsMarkdown(ctx: MarkdownContext): string {
  const answer = ctx.projectAnswers.get(projectRequestKey({ kind: "environments" }));
  if (answer === undefined)
    return "_This project's environments, their threads and changes: open the reply in BB to see them._";
  if (!answer.ok) return `**Environments** · _${answer.message}_`;
  if (!("environments" in answer)) return "";
  const all = answer.environments;
  if (all.length === 0) return "**Environments** · none in this project";
  const { shown, filtered } = defaultEnvironments(all);
  const running = all.reduce((sum, environment) => sum + environment.threadCounts.running, 0);
  const header = [
    "**Environments**",
    filtered ? `${shown.length} with live threads of ${all.length}` : `${all.length}`,
    running > 0 ? `${running} running` : "",
  ]
    .filter((part) => part !== "")
    .join(" · ");
  const rows = shown.slice(0, MARKDOWN_ROWS);
  const items = rows.map((environment) => environmentItem(environment, answer.fetchedAt));
  const left = all.length - rows.length;
  return paragraphs([
    header,
    items.join("\n"),
    left > 0
      ? `_… and ${left} more environment${left === 1 ? "" : "s"}${filtered ? " without live threads" : ""}_`
      : "",
  ]);
}

function environmentItem(environment: EnvironmentInfo, now: number): string {
  const title = environmentTitle(environment);
  const life = LIFE_LABEL[environment.life];
  const kind = [kindLabel(environment), environment.current ? "this thread" : "", life ?? ""]
    .filter((part) => part !== "")
    .join(", ");
  const parts = [
    `**${title.replace(/[*_`[\]\\]/g, "\\$&")}** (${kind})`,
    ...environmentGit(environment),
    threadSummary(environment),
    environment.activeAt === null ? "" : relativeTime(environment.activeAt, now),
  ];
  const live = liveThreads(environment).slice(0, ENVIRONMENT_THREAD_LINES);
  const threads = live.map(
    (thread) =>
      `  - ${thread.subthread ? "↳ " : ""}${thread.title.replace(/[*_`[\]\\]/g, "\\$&")} — ${threadStatusLabel(thread)}`,
  );
  return [`- ${parts.filter((part) => part !== "").join(" · ")}`, ...threads].join("\n");
}

/** The git facts of an environment's detail: changes, position, pull request; or why they couldn't be read. */
function environmentGit(environment: EnvironmentInfo): string[] {
  const detail = environment.detail;
  if (detail === null) return [];
  const checkout = detail.checkout;
  if (!checkout.ok)
    return [`_${checkout.message}_${checkout.path === null ? "" : ` (\`${checkout.path}\`)`}`];
  const position =
    checkout.checkout === "detached"
      ? `detached ${checkout.head ?? ""}`.trim()
      : checkout.onBase
        ? checkout.base === checkout.defaultBranch
          ? "default branch"
          : `on base ${checkout.base}`
        : aheadBehindLabel(checkout);
  const pull = detail.pull;
  let pr = "";
  if (pull !== null && !pull.ok) pr = "pull request unknown";
  else if (pull !== null && pull.pullRequest === null) pr = noPullLabel(pull.forge);
  else if (pull !== null && pull.pullRequest !== null) {
    // Local (bb-plugins): Source Control's own status line, and when it last read the pull request, if it says.
    const request = pull.pullRequest;
    const url = webUrl(request.url, ["https:"]);
    const label = `#${request.number}`;
    const read = forgeReadAt(pull.forge);
    const when =
      read === null
        ? ""
        : read.failed !== null
          ? `, ${read.at === null ? "never read" : `read ${relativeTime(read.at, detail.fetchedAt)}`}, last read failed`
          : `, read ${relativeTime(read.at ?? detail.fetchedAt, detail.fetchedAt)}`;
    pr = `PR ${url === null ? label : link(label, url)} ${PR_STATE_LABEL[request.state]}, ${pull.line.toLowerCase()}${when}`;
  }
  return [uncommittedLabel(checkout), position, pr];
}

/** Cards listed per Board column before "… and N more". */
const BOARD_COLUMN_ROWS = 20;

const BOARD_TITLE: Record<string, [string, string, string]> = {
  list: ["Board", "item", "items"],
  tasks: ["Tasks", "task", "tasks"],
  issues: ["Issues", "issue", "issues"],
  pulls: ["Pull requests", "pull request", "pull requests"],
};

/** One card: `` `KEY` title `` (linked when it has a URL), then priority, owners, labels, due and live agents. */
function boardCardLine(card: BoardCard, today: number): string {
  const url = card.url === null ? null : webUrl(card.url, ["http:", "https:"]);
  const parts: string[] = [];
  if (card.priority !== null && card.priority !== "none")
    parts.push(card.priority === "urgent" ? "‼️ urgent" : card.priority);
  if (card.owners.length > 0) parts.push(card.owners.join(", "));
  if (card.labels.length > 0) parts.push(card.labels.map((label) => label.name).join(", "));
  if (card.due !== null) {
    parts.push(
      cardLate(card, today)
        ? `**due ${formatDay(card.due, today)} (${relativeDue(card.due, today).text})**`
        : `due ${formatDay(card.due, today)}`,
    );
  }
  if (card.parent !== null) parts.push(`sub-task of ${card.parent}`);
  if (card.agents > 0)
    parts.push(`🟢 ${card.agents} ${card.agents === 1 ? "agent" : "agents"} working`);
  const title = url === null ? card.title : link(card.title, url);
  return `- ${card.key === null ? "" : `\`${card.key}\` `}${title}${parts.length === 0 ? "" : ` · ${parts.join(" · ")}`}`;
}

/** A Board as a list per column, in the board's column order, with counts. */
function boardMarkdown(
  items: Value | undefined,
  columns: Value | undefined,
  today: number,
): string {
  const read = readBoard(items, columns);
  if (!read.ok) return `_(${read.error})_`;
  const board = read.value;
  const [title, one, many] = BOARD_TITLE[board.source]!;
  const notes = [
    `${board.total}${board.truncated ? "+" : ""} ${board.total === 1 ? one : many}`,
    board.hidden > 0 ? `${board.hidden} in other columns not shown` : "",
    board.skipped > 0 ? `${board.skipped} without a title left out` : "",
  ].filter((note) => note !== "");
  return paragraphs([
    `**${title}** · ${notes.join(" · ")}`,
    ...board.columns.map((column) => {
      const shown = column.cards.slice(0, BOARD_COLUMN_ROWS);
      return [
        `**${column.label}** (${column.cards.length})`,
        ...(shown.length === 0 ? ["_none_"] : shown.map((card) => boardCardLine(card, today))),
        ...(shown.length < column.cards.length
          ? [moreLine(shown.length, column.cards.length, one)]
          : []),
      ].join("\n");
    }),
  ]);
}

const ROADMAP_MARKS: Record<RoadmapStatus, string> = {
  done: "✅",
  active: "🔵",
  planned: "⚪",
  blocked: "⛔",
  "at-risk": "🟠",
};

/** A Roadmap as its lanes, each item with its dates, status, progress, owner and what it comes after; late items marked. */
function roadmapMarkdown(items: Value | undefined, today: number): string {
  const read = readRoadmap(items, today);
  if (!read.ok) return `_(${read.error})_`;
  const roadmap = read.value;
  if (roadmap.items.length === 0) return "**Roadmap** · no items";
  const first = Math.min(...roadmap.items.map((item) => item.start));
  const last = Math.max(...roadmap.items.map((item) => item.end));
  const late = roadmap.items.filter((item) => item.late).length;
  const header = [
    `**Roadmap** · ${formatRange(first, last, today)}`,
    `${roadmap.items.length} ${roadmap.items.length === 1 ? "item" : "items"}`,
    late > 0 ? `${late} late` : "",
  ].filter((part) => part !== "");
  const byIndex = new Map(roadmap.items.map((item) => [item.index, item]));
  const lanes = roadmap.lanes.map((lane) => {
    const lines = lane.items.map((item) => {
      const when = item.milestone
        ? `${formatDay(item.start, today)} (milestone)`
        : `${formatRange(item.start, item.end, today)} (${formatDays(itemDays(item))})`;
      const parts = [when];
      if (!item.milestone) parts.push(ROADMAP_STATUS_LABEL[item.status].toLowerCase());
      if (item.progress !== null && !item.milestone && item.status !== "done")
        parts.push(`${Math.round(item.progress)}%`);
      if (item.owner !== null) parts.push(item.owner);
      if (item.after !== null) {
        const before = item.afterIndex === null ? undefined : byIndex.get(item.afterIndex);
        parts.push(
          before === undefined
            ? `after ${item.after}`
            : `after ${before.title}${item.overlap ? " (overlaps it)" : ""}`,
        );
      }
      if (item.late)
        parts.push(
          `**late: ${item.milestone ? "was due" : "ended"} ${formatDay(item.end, today)}**`,
        );
      return `- ${item.milestone ? "◆" : ROADMAP_MARKS[item.status]} ${item.title} — ${parts.join(" · ")}`;
    });
    return [...(lane.name === "" ? [] : [`**${lane.name}**`]), ...lines].join("\n");
  });
  const skipped =
    roadmap.skipped.length === 0
      ? ""
      : `_Left out (no usable dates): ${roadmap.skipped.map((skip) => `${skip.title} (${skip.reason})`).join(", ")}_`;
  return paragraphs([header.join(" · "), ...lanes, skipped]);
}

const HEALTH_MARKS: Record<Health, string> = {
  "off-track": "🔴",
  blocked: "⛔",
  "at-risk": "🟠",
  "on-track": "🟢",
  "not-started": "⚪",
  done: "✅",
};

/** A Status report: the summary, then one line per item worst first, its note indented under it. */
function statusMarkdown(items: Value | undefined, today: number): string {
  const read = readStatus(items, today);
  if (!read.ok) return `_(${read.error})_`;
  const report = read.value;
  if (report.items.length === 0) return "**Status** · nothing to report";
  const lines = report.items.slice(0, MARKDOWN_ROWS).map((item) => {
    const parts = [item.status === null ? (item.given ?? "no status") : HEALTH_LABEL[item.status]];
    if (item.progress !== null) parts.push(`${Math.round(item.progress)}%`);
    if (item.owner !== null) parts.push(item.owner);
    if (item.due !== null) {
      const due = relativeDue(item.due, today);
      parts.push(
        item.status === "done"
          ? formatDay(item.due, today)
          : item.late
            ? `**${due.text}**`
            : `${due.text} (${formatDay(item.due, today)})`,
      );
    }
    const mark = item.status === null ? "⚪" : HEALTH_MARKS[item.status];
    const note = item.note === null ? [] : item.note.split(/\r?\n/).map((line) => `  ${line}`);
    return [`- ${mark} **${item.name}** — ${parts.join(" · ")}`, ...note].join("\n");
  });
  return paragraphs([
    `**Status** · ${healthSummary(report)}`,
    lines.join("\n"),
    moreLine(Math.min(report.items.length, MARKDOWN_ROWS), report.items.length, "item"),
  ]);
}

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const MANAGE_TEXT: GroupText = {
  markdown: {
    Board: (_, props) => boardMarkdown(props.items, props.columns, localDay(new Date())),
    Roadmap: (_, props) => roadmapMarkdown(props.items, localDay(new Date())),
    Status: (_, props) => statusMarkdown(props.items, localDay(new Date())),
    Plan: (_, props) => planMarkdown(props.steps),
    Decision: (_, props) => decisionMarkdown(props.options, props.criteria),
    Estimate: (_, props) => estimateMarkdown(props.tasks, props.unit),
    Environments: (_node, _props, ctx) => environmentsMarkdown(ctx),
  },
  shows: {
    Environments: { request: () => ({ ok: true, value: { kind: "environments" } }) },
  },
};
