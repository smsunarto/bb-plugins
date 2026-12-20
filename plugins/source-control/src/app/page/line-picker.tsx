/** A keyboard and touch alternative to the line-number gutter. Only the open
 * picker reads the current file's cached patch and indexes its lines. */
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useContext, useMemo, useRef, useState } from "react";
import type { ChangeKey } from "../../core/ids.ts";
import { FileName, parsePatch } from "../file-cards.tsx";
import { lineKey } from "../review-model.ts";
import { cx } from "../format.ts";
import { Hint } from "../ui.tsx";
import { openNewComposer, type DiffLineSide } from "./composer-drafts.ts";
import { JumpList, PICKER } from "./jump-list.tsx";
import { usePatch, type PatchStore } from "./patches.ts";
import { FocusContext } from "./review-focus.ts";

type CodeLine = { side: DiffLineSide; number: number; text: string; context: boolean };

/** Match Pierre's unified order. A context line is offered once, on the new side. */
export function commentLines(patch: string) {
  const parsed = parsePatch(patch);
  const rows: CodeLine[] = [];
  if (!parsed) return rows;
  for (const hunk of parsed.hunks) {
    let old = hunk.deletionStart;
    let next = hunk.additionStart;
    for (const part of hunk.hunkContent) {
      if (part.type === "change") {
        for (let i = 0; i < part.deletions; i++) {
          const text = parsed.deletionLines[part.deletionLineIndex + i] ?? "";
          rows.push({ side: "deletions", number: old++, text: text.trimEnd(), context: false });
        }
      } else old += part.lines;
      const count = part.type === "change" ? part.additions : part.lines;
      for (let i = 0; i < count; i++) {
        const text = parsed.additionLines[part.additionLineIndex + i] ?? "";
        rows.push({
          side: "additions",
          number: next++,
          text: text.trimEnd(),
          context: part.type === "context",
        });
      }
    }
  }
  return rows;
}

const rowKey = (row: CodeLine) => lineKey(row.side, row.number);
const lineLabel = (row: CodeLine) =>
  `${row.side === "deletions" ? "Old line" : "Line"} ${row.number}`;

function LineResults({
  store,
  path,
  pick,
}: {
  store: PatchStore;
  path: string;
  pick: (row: CodeLine) => void;
}) {
  const entry = usePatch(store, path);
  const [query, setQuery] = useState("");
  const patch = entry?.state === "ready" ? entry.file?.patch : undefined;
  const lines = useMemo(() => (patch ? commentLines(patch) : []), [patch]);
  const rows = useMemo(() => {
    const value = query.trim().toLowerCase();
    if (!value) return lines;
    if (/^#?\d+$/.test(value)) {
      const number = Number(value.replace(/^#/, ""));
      return lines.filter((line) => line.number === number);
    }
    return lines.filter((line) => line.text.toLowerCase().includes(value));
  }, [query, lines]);
  if (!entry || entry.state === "loading")
    return <Skeleton aria-label="Loading lines" className="h-20" />;
  if (!lines.length)
    return (
      <p className="m-0 p-2 text-xs text-muted-foreground">No lines are available for this file.</p>
    );
  return (
    <JumpList
      rows={rows}
      label="Find line"
      placeholder="Find by line number or code…"
      listLabel="Comment on a line"
      empty="No matching lines in this diff."
      rowKey={rowKey}
      title={(row) => `${lineLabel(row)} · ${row.text}`}
      onSearch={setQuery}
      onPick={pick}
    >
      {(row) => (
        <>
          <span
            className={cx(
              "w-14 shrink-0 text-end font-mono text-xs tabular-nums",
              row.context
                ? "text-muted-foreground"
                : row.side === "deletions"
                  ? "text-destructive-text"
                  : "text-success-foreground",
            )}
          >
            <span aria-hidden>
              {row.context ? "" : row.side === "deletions" ? "−" : "+"}
              {row.number}
            </span>
            <span className="sr-only">{lineLabel(row)}</span>
          </span>
          <span className="min-w-0 truncate font-mono text-xs" translate="no">
            {row.text.trim() || "·"}
          </span>
        </>
      )}
    </JumpList>
  );
}

export function LinePicker({
  changeKey,
  path,
  head,
  store,
}: {
  changeKey: ChangeKey;
  path: string;
  head: string;
  store: PatchStore;
}) {
  const focus = useContext(FocusContext);
  const [open, setOpen] = useState(false);
  const picked = useRef(false);
  const pick = (line: CodeLine) => {
    picked.current = true;
    setOpen(false);
    openNewComposer(changeKey, path, line.side, line.number);
    focus?.reveal({
      id: "composer:" + rowKey(line),
      anchor: {
        path,
        line: line.number,
        side: line.side === "deletions" ? "LEFT" : "RIGHT",
        startLine: null,
        head,
      },
    });
  };
  const label = `Comment on a line in ${path}`;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) picked.current = false;
        setOpen(next);
      }}
    >
      <Hint label="Comment on a line">
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            tone="muted"
            size="icon-xs"
            aria-label={label}
            className="shrink-0 max-md:size-11 pointer-coarse:size-11"
          >
            <Icon name="MessageSquare" aria-hidden />
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent
        align="end"
        collisionPadding={8}
        className={PICKER}
        mobileTitle={label}
        aria-label={label}
        onCloseAutoFocus={(event) => {
          if (picked.current) event.preventDefault();
        }}
      >
        <div className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-xs">
          <Icon name="MessageSquare" className="size-3.5 shrink-0" aria-hidden />
          <FileName path={path} />
        </div>
        {open ? <LineResults path={path} store={store} pick={pick} /> : null}
      </PopoverContent>
    </Popover>
  );
}
