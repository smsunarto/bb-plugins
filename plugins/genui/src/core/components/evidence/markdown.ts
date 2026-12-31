import { parseUrl as webUrl } from "../../kit/fields";
import type { UiNode, Value } from "../../language/types";
import { projectRequestKey } from "../project/project";
import {
  MARKDOWN_ROWS,
  TONE_DOTS,
  escapeProse,
  link,
  lookup,
  moreLine,
  paragraphs,
  plainMarkdown,
  remoteImage,
  table,
  type GroupText,
  type MarkdownContext,
} from "../text";
import {
  acceptanceVerdict,
  cellsLine,
  checkLabel,
  isCellGap,
  isGap,
  needsPlaces,
  ownerContradiction,
  readAcceptance,
  type Check,
  type Evidence as AcceptanceEvidence,
} from "./acceptance";
import { conditionDifferences, conditionsWarning, readCompare, type CompareImage } from "./compare";
import { PLUGIN_ACTION_LABEL, parsePluginClaims, pluginRows, type PluginClaim } from "./plugins";

// ── Plugins ─────────────────────────────────────────────────────────────────

/** What the reply says it did to a plugin, when BB wasn't asked or couldn't say. */
function claimLine(claim: PluginClaim): string {
  return `- \`${claim.id}\` — ${PLUGIN_ACTION_LABEL[claim.action]}${claim.note === null ? "" : `: ${plainMarkdown(claim.note)}`}`;
}

/** The plugins a reply says it installed, reloaded or removed, each with what BB runs now. */
function pluginsMarkdown(node: UiNode, ctx: MarkdownContext): string {
  const props: Readonly<Record<string, Value>> = node.props;
  const claims = parsePluginClaims(props.items);
  if (!claims.ok) return `_(error: ${claims.error})_`;
  const answer = ctx.projectAnswers.get(
    projectRequestKey({ kind: "plugins", ids: claims.value.map((claim) => claim.id) }),
  );
  if (answer === undefined || !answer.ok || !("plugins" in answer)) {
    const why =
      answer === undefined
        ? "as the reply reports; open it in BB for each plugin's status"
        : answer.ok
          ? ""
          : answer.message;
    return paragraphs([
      `**Plugins**${why === "" ? "" : ` · _${why}_`}`,
      claims.value.map(claimLine).join("\n"),
    ]);
  }
  const lines = pluginRows(claims.value, answer.plugins).map((row) => {
    const { claim, state } = row;
    const name = state.found
      ? `**${plainMarkdown(state.name)}**${state.name === state.id ? "" : ` (\`${state.id}\`)`}${state.version === null ? "" : ` v${state.version}`}`
      : `\`${claim.id}\``;
    const facts = [
      PLUGIN_ACTION_LABEL[claim.action],
      `${lookup(TONE_DOTS, row.tone)} ${row.stateLabel}`,
      state.found ? plainMarkdown(state.source) : "",
    ];
    const line = [`- ${name} — ${facts.filter((part) => part !== "").join(" · ")}`];
    if (row.problem !== null) line.push(`  - ${plainMarkdown(row.problem)}`);
    if (claim.note !== null) line.push(`  - ${plainMarkdown(claim.note)}`);
    return line.join("\n");
  });
  return paragraphs(["**Plugins**", lines.join("\n")]);
}

/** One compared image: its label, where it is (an https image inline), its capture facts and note. */
function compareImageLine(image: CompareImage, position: number): string {
  const remote = remoteImage(image.src, image.label);
  const facts = image.meta.map(([key, value]) => `${key} ${value}`).join(" · ");
  const parts = [
    remote ?? `\`${image.src}\``,
    facts,
    image.note === null ? "" : escapeProse(image.note),
  ].filter((part) => part !== "");
  return `${position + 1}. **${escapeProse(image.label)}**${position === 0 ? " (reference)" : ""} — ${parts.join(" — ")}`;
}

/** Compare as its images (the reference first) and each condition mismatch against the reference; the pixel views need BB. */
function compareMarkdown(value: Value | undefined): string {
  const read = readCompare(value);
  if (!read.ok) return `_(${read.error})_`;
  const [reference, ...others] = read.images;
  if (reference === undefined) return "**Image comparison** · no images";
  const warnings = others.flatMap((other) => {
    const warning = conditionsWarning(
      conditionDifferences(reference, other),
      reference.label,
      other.label,
    );
    return warning === null
      ? []
      : [`⚠️ ${others.length > 1 ? `${escapeProse(other.label)}: ` : ""}${escapeProse(warning)}`];
  });
  const title =
    others.length === 0
      ? `**Image comparison** · only the reference so far`
      : `**Image comparison** · ${escapeProse(reference.label)} vs ${others.map((other) => escapeProse(other.label)).join(", ")}`;
  return paragraphs([
    title,
    read.images.map(compareImageLine).join("\n"),
    warnings.join("\n"),
    read.ignored > 0
      ? `_${read.ignored} ${read.ignored === 1 ? "entry" : "entries"} without a src left out_`
      : "",
    others.length === 0
      ? ""
      : "_Side by side, wipe, overlay and the pixel difference with its changed regions show in BB._",
  ]);
}

/** A check as one glyph: checked results filled, a claim 💬, nothing run ⚪, n/a ➖. */
function acceptanceMark(check: Check): string {
  if (check.notApplicable) return "➖";
  return {
    passed: "✅",
    failed: "❌",
    blocked: "⛔",
    untested: "⚪",
    claimed: "💬",
    skipped: "⏭️",
  }[check.status];
}

/** Evidence inline: a file as `path:line`, a web link, an image by its path, the first line of a tool's text. */
function acceptanceEvidence(item: AcceptanceEvidence): string {
  const label = item.label === null ? "" : `${escapeProse(item.label)}: `;
  if (item.kind === "file")
    return `${label}\`${item.path}${item.line === null ? "" : `:${item.line}${item.endLine === null ? "" : `-${item.endLine}`}`}\``;
  if (item.kind === "text") {
    const first = item.text.split("\n")[0]!.trim();
    return `${label}“${escapeProse(first.length > 120 ? `${first.slice(0, 119)}…` : first)}”`;
  }
  const href = item.kind === "url" ? item.url : item.src;
  const url = webUrl(href, ["https:", "http:"]);
  return url === null
    ? `${label}\`${href}\``
    : link(
        item.label ??
          (item.kind === "image" ? "image" : url.host + url.pathname.replace(/\/$/, "")),
        url,
      );
}

/** A check's detail lines under its list item: the note, method, run and time, and its evidence. */
function acceptanceDetail(check: Check): string[] {
  const facts = [check.method, check.run, check.at].filter((part) => part !== null);
  return [
    check.note === null ? "" : `  ${escapeProse(check.note.replace(/\s*\n\s*/g, " "))}`,
    facts.length === 0 ? "" : `  _${facts.map(escapeProse).join(" · ")}_`,
    check.evidence.length === 0
      ? ""
      : `  Evidence: ${check.evidence.map(acceptanceEvidence).join(" · ")}`,
  ].filter((part) => part !== "");
}

/**
 * Acceptance as text: the verdict first, what needs the user, the owner's
 * limitations, then a matrix as a table of marks with every gap listed under
 * it, or one line per criterion with its note and evidence.
 */
function acceptanceMarkdown(criteria: Value | undefined, columns: Value | undefined): string {
  const read = readAcceptance(criteria, columns);
  if (!read.ok) return `_(${read.error})_`;
  const report = read.report;
  const verdict = acceptanceVerdict(report);
  const title = `**${escapeProse(report.title ?? "Acceptance")}**`;
  if (report.criteria.length === 0) return `${title} · no criteria yet`;
  const more =
    report.criteria.length > MARKDOWN_ROWS
      ? `_… and ${report.criteria.length - MARKDOWN_ROWS} more criteria_`
      : "";
  const contradiction = ownerContradiction(report, verdict);
  const cells = cellsLine(verdict);
  const head = [
    [
      title,
      `${report.criteria.length} ${report.criteria.length === 1 ? "criterion" : "criteria"}`,
      verdict.optional.total > 0 ? `${verdict.optional.total} optional` : "",
      report.columns.length > 0 ? `${report.columns.length} conditions` : "",
      report.hiddenColumns > 0 ? `${report.hiddenColumns} more not shown` : "",
    ]
      .filter((part) => part !== "")
      .join(" · "),
    `**${verdict.headline}**: ${[verdict.proven, ...verdict.parts].join(" · ")}`,
    cells === null ? "" : `_${cells}_`,
    contradiction === null ? "" : `⚠️ ${contradiction}`,
    report.statedVerdict === null ? "" : `Stated verdict: “${escapeProse(report.statedVerdict)}”`,
  ].filter((part) => part !== "");
  const needs =
    verdict.needsYou.length === 0
      ? ""
      : [
          "**Needs you**",
          ...verdict.needsYou.map(
            (item) =>
              `- ${escapeProse(item.what || "Your input")} — ${escapeProse(needsPlaces(item))}`,
          ),
        ].join("\n");
  const limitations =
    report.limitations.length === 0
      ? ""
      : [
          "Limitations the owner stated:",
          ...report.limitations.map((item) => `- ${escapeProse(item)}`),
        ].join("\n");
  const shown = report.criteria.slice(0, MARKDOWN_ROWS);
  if (report.columns.length === 0) {
    const lines = shown.map((criterion) => {
      const check = criterion.own;
      const optional = criterion.required ? "" : " _(optional)_";
      return [
        `- ${acceptanceMark(check)} ${escapeProse(criterion.name)}${optional} — ${escapeProse(checkLabel(check))}`,
        ...acceptanceDetail(check),
      ].join("\n");
    });
    return paragraphs([
      head.join("\n"),
      needs,
      limitations,
      [lines.join("\n"), more].filter((part) => part !== "").join("\n"),
    ]);
  }
  const rows = shown.map((criterion) => [
    `${acceptanceMark(criterion.own)} ${criterion.name}${criterion.required ? "" : " (optional)"}`,
    ...criterion.cells!.map((check) => acceptanceMark(check)),
  ]);
  const marks = new Set(
    shown.flatMap((criterion) => [criterion.own, ...criterion.cells!].map(acceptanceMark)),
  );
  const legend = Object.entries({
    "✅": "passed",
    "❌": "failed",
    "⛔": "blocked",
    "⚪": "not tested",
    "💬": "only claimed",
    "⏭️": "skipped",
    "➖": "not applicable",
  })
    .filter(([mark]) => marks.has(mark))
    .map(([mark, word]) => `${mark} ${word}`)
    .join(" · ");
  // Each open criterion's own note (when it has one), then its open cells; only cells are counted.
  let gapCells = 0;
  const gaps = shown.flatMap((criterion) => {
    if (!isGap(criterion)) return [];
    const own = acceptanceDetail({ ...criterion.own, method: null, run: null, at: null });
    const name = `- ${acceptanceMark(criterion.own)} **${escapeProse(criterion.name)}**${criterion.own.by === null ? "" : ` (${escapeProse(criterion.own.by)})`}`;
    const row = own.length === 0 ? [] : [[name].concat(own).join("\n")];
    const cells = criterion.cells!.flatMap((check, position) => {
      if (!isCellGap(check)) return [];
      const where = `${escapeProse(criterion.name)} · ${escapeProse(report.columns[position] ?? "")}`;
      return [
        [
          `- ${acceptanceMark(check)} ${where} — ${escapeProse(checkLabel(check))}`,
          ...acceptanceDetail(check),
        ].join("\n"),
      ];
    });
    gapCells += cells.length;
    return row.concat(cells);
  });
  const gapList = gaps.slice(0, MARKDOWN_ROWS);
  return paragraphs([
    head.join("\n"),
    needs,
    limitations,
    [table(["Criterion", ...report.columns], rows), more].filter((part) => part !== "").join("\n"),
    `_${legend}_`,
    gapList.length === 0
      ? ""
      : [
          `**Gaps** (${gapCells} ${gapCells === 1 ? "cell" : "cells"})`,
          ...gapList,
          moreLine(gapList.length, gaps.length, "gap"),
        ]
          .filter((part) => part !== "")
          .join("\n"),
  ]);
}

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const EVIDENCE_TEXT: GroupText = {
  markdown: {
    Acceptance: (_, props) => acceptanceMarkdown(props.criteria, props.columns),
    Compare: (_, props) => compareMarkdown(props.images),
    Plugins: (node, _, ctx) => pluginsMarkdown(node, ctx),
  },
  shows: {
    Acceptance: {
      images: ({ criteria, columns }) => {
        const read = readAcceptance(criteria, columns);
        if (!read.ok) return [];
        return read.report.criteria.flatMap((criterion) =>
          [criterion.own, ...(criterion.cells ?? [])].flatMap((check) =>
            check.evidence.flatMap((evidence) => (evidence.kind === "image" ? [evidence.src] : [])),
          ),
        );
      },
    },
    Compare: {
      images: ({ images }) => {
        const compared = readCompare(images);
        return compared.ok ? compared.images.map((image) => image.src) : [];
      },
    },
    Plugins: {
      request: ({ items }) => {
        const claims = parsePluginClaims(items);
        return claims.ok
          ? { ok: true, value: { kind: "plugins", ids: claims.value.map((claim) => claim.id) } }
          : claims;
      },
    },
  },
};
