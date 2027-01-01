import type { UsageReport } from "../../core/reply/usage";

/** `bb genui stats` as text: the totals, then one line per component. */
export function usageText(report: UsageReport, all: boolean): string {
  const { ui, app, tool, broken } = report.blocks;
  const used = report.components.filter((row) => row.blocks > 0);
  const rows = all ? report.components : used;
  const cells = [
    ["Component", "Group", "Blocks", "Calls", "Threads"],
    ...rows.map((row) => [row.name, row.group, row.blocks, row.calls, row.threads].map(String)),
  ];
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  const lines = cells.map((row) =>
    row
      .map((cell, column) =>
        column < 2 ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!),
      )
      .join("  "),
  );
  return [
    `${report.threadsWithUi} of ${report.threads} threads show UI: ${ui} ui blocks (${broken} broken) and ${app} apps, ${tool} of them sent with render_ui.`,
    `${used.length} of ${report.components.length} components used.`,
    "",
    ...lines,
    "",
  ].join("\n");
}
