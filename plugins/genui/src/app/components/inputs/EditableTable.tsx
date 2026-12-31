// An editable table over a list-of-objects state: typed cells, add and remove
// rows. A table where the UI has room, one card per row on a phone (a
// container query, so a narrow pane gets cards too). Totals are the spec's:
// it reads the same state. The rules live in choose-logic.ts.
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import type { PropsOf, Value } from "../../../core/language/types";
import { Button as BaseButton } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { useUiRuntime } from "../../block/runtime";
import { text } from "../../block/values";
import {
  blankRow,
  parseNumberInput,
  setCell,
  tableColumns,
  tableRows,
  type ColumnType,
  type TableColumn,
  type TableRow,
} from "../../../core/components/inputs/choose-logic";
import { EmptyState, ErrorLine } from "../content/display";
import { FieldValidationMessage, useFieldValidation } from "./fieldValidation";
import { CAPTION_LINE } from "../kit/styles";
import { RISE, useEntrance } from "../kit/motion";
import { Input } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import { Checkbox } from "@bb-plugins/ui/checkbox";

/**
 * Grid track per column type in the table layout; the last track holds the
 * remove button. Small minimums, so many columns narrow their fields instead
 * of overflowing the frame.
 */
const TRACK: Record<ColumnType, string> = {
  text: "minmax(4rem,2fr)",
  number: "minmax(3.5rem,1fr)",
  boolean: "minmax(2.5rem,0.6fr)",
};

const ALIGN: Record<ColumnType, string> = {
  text: "",
  number: "text-right",
  boolean: "text-center",
};

export function EditableTable({ props }: { props: PropsOf<"EditableTable"> }) {
  const { setValue } = useUiRuntime();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  // Where focus goes after the next render: a new row's first field, or the
  // control that takes a removed row's place.
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    const selector = pendingFocus.current;
    if (selector === null) return;
    pendingFocus.current = null;
    root.current?.querySelector<HTMLElement>(selector)?.focus();
  });
  const binding = props.value;
  const validation = useFieldValidation(binding.value, props.checks, "EditableTable");
  const rows = tableRows(binding.value);
  if (rows === null) return <ErrorLine message="EditableTable rows must be objects, one per row" />;
  const columns = tableColumns(props.columns, rows);
  if (columns.length === 0) return null;
  const label = props.label ?? null;
  const name = label ?? binding.name;
  const grid = {
    "--cols": [...columns.map((column) => TRACK[column.type]), "2rem"].join(" "),
  } as CSSProperties;

  const add = () => {
    validation.touch();
    pendingFocus.current = `[data-row="${rows.length}"] [data-field]`;
    setValue(binding.name, [...rows, blankRow(columns)]);
  };
  const remove = (index: number) => {
    validation.touch();
    pendingFocus.current =
      index < rows.length - 1 ? `[data-row="${index}"] [data-remove]` : "[data-add]";
    setValue(
      binding.name,
      rows.filter((_, position) => position !== index),
    );
  };

  return (
    <div ref={root} className="@container flex min-w-0 flex-col gap-2">
      {label === null ? null : (
        <span id={`${id}-label`} className={CAPTION_LINE} title={label}>
          {label}
        </span>
      )}
      {rows.length === 0 ? (
        <EmptyState className="h-10 w-full rounded-lg">
          <p className="m-0 rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
            No rows yet
          </p>
        </EmptyState>
      ) : (
        <div
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
          role="table"
          aria-labelledby={label === null ? undefined : `${id}-label`}
          aria-label={label === null ? binding.name : undefined}
          style={grid}
          className="flex min-w-0 flex-col gap-2 @lg:gap-0"
        >
          <div
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
            role="row"
            className="hidden min-w-0 gap-2 border-b border-border pb-2 @lg:grid @lg:[grid-template-columns:var(--cols)]"
          >
            {columns.map((column) => (
              <span
                key={column.key}
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
                role="columnheader"
                className={cn(
                  "truncate text-xs font-medium text-muted-foreground",
                  ALIGN[column.type],
                )}
              >
                {column.label}
              </span>
            ))}
            <span // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
              role="columnheader"
            >
              <span className="sr-only">Remove</span>
            </span>
          </div>
          {rows.map((row, index) => (
            <EditableRow
              // Rows are positional: a state row has no identity of its own.
              key={index}
              id={`${id}-${index}`}
              index={index}
              row={row}
              columns={columns}
              tableName={name}
              onChange={(key, value) => setValue(binding.name, setCell(rows, index, key, value))}
              onRemove={() => remove(index)}
            />
          ))}
        </div>
      )}
      <BaseButton
        type="button"
        size="sm"
        variant="ghost"
        data-add=""
        onClick={add}
        className="w-fit gap-1 text-[13px] text-muted-foreground hover:text-foreground md:pointer-fine:-ml-2 max-md:min-h-11 pointer-coarse:min-h-11"
      >
        <Icon name="Plus" aria-hidden className="size-3.5" />
        Add row
      </BaseButton>
      <FieldValidationMessage
        id={validation.errorId}
        message={validation.showError ? validation.firstError : null}
      />
    </div>
  );
}

function EditableRow({
  id,
  index,
  row,
  columns,
  tableName,
  onChange,
  onRemove,
}: {
  id: string;
  index: number;
  row: TableRow;
  columns: readonly TableColumn[];
  tableName: string;
  onChange: (key: string, value: Value) => void;
  onRemove: () => void;
}) {
  const rise = useEntrance<HTMLDivElement>(RISE);
  return (
    <div
      ref={rise}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
      role="row"
      data-row={index}
      className="relative grid min-w-0 grid-cols-1 gap-2 rounded-lg bg-surface-recessed py-3 pl-3 pr-10 @lg:items-center @lg:rounded-none @lg:border-b @lg:border-border/60 @lg:bg-transparent @lg:px-0 @lg:py-1 @lg:[grid-template-columns:var(--cols)] @lg:last:border-b-0"
    >
      {columns.map((column, position) => {
        const field = `${id}-${position}`;
        const cell = Object.hasOwn(row, column.key) ? row[column.key] : null;
        return (
          <div
            key={column.key}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
            role="cell"
            className="grid min-w-0 grid-cols-[minmax(0,5.5rem)_minmax(0,1fr)] items-center gap-3 @lg:block"
          >
            <Label
              htmlFor={field}
              className="truncate text-xs font-normal leading-5 text-muted-foreground @lg:sr-only"
            >
              {column.label}
            </Label>
            <CellField
              id={field}
              type={column.type}
              value={cell}
              name={`${column.label}, row ${index + 1}`}
              onChange={(value) => onChange(column.key, value)}
            />
          </div>
        );
      })}
      <div // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- rows are grids that stack at narrow widths, which a table can't
        role="cell"
        className="absolute right-2 top-3 @lg:static @lg:flex @lg:justify-center"
      >
        <BaseButton
          type="button"
          variant="ghost"
          size="icon"
          data-remove=""
          aria-label={`Remove row ${index + 1} of ${tableName}`}
          onClick={onRemove}
          className="size-7 touch-manipulation text-muted-foreground max-md:size-11 pointer-coarse:size-11 [&_[data-icon-root]]:size-3.5"
        >
          <Icon name="X" aria-hidden />
        </BaseButton>
      </div>
    </div>
  );
}

function CellField({
  id,
  type,
  value,
  name,
  onChange,
}: {
  id: string;
  type: ColumnType;
  value: Value;
  name: string;
  onChange: (value: Value) => void;
}) {
  if (type === "number")
    return <NumberField id={id} value={value} name={name} onChange={onChange} />;
  if (type === "boolean") {
    const checked = value === true;
    return (
      // Narrow, the box lines up with the fields' left edge; in the table it is centered.
      <span className="flex h-8 items-center @lg:justify-center max-md:h-11 pointer-coarse:h-11">
        <Checkbox
          id={id}
          data-field=""
          checked={checked}
          aria-label={name}
          onCheckedChange={(next) => onChange(next === true)}
        />
      </span>
    );
  }
  return (
    <Input
      id={id}
      type="text"
      data-field=""
      value={text(value)}
      aria-label={name}
      autoComplete="off"
      enterKeyHint="next"
      onChange={(event) => onChange(event.currentTarget.value)}
      className="h-8 px-2 text-[13px]"
    />
  );
}

/**
 * A number cell with a decimal keyboard. What is typed stays as typed while
 * the field has focus; every readable value is written at once (empty is
 * null), so the spec's totals follow keystroke by keystroke.
 */
function NumberField({
  id,
  value,
  name,
  onChange,
}: {
  id: string;
  value: Value;
  name: string;
  onChange: (value: Value) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && parseNumberInput(draft) === undefined;
  return (
    <Input
      id={id}
      type="text"
      inputMode="decimal"
      data-field=""
      value={draft ?? text(value)}
      aria-label={name}
      aria-invalid={invalid || undefined}
      autoComplete="off"
      enterKeyHint="next"
      onChange={(event) => {
        const typed = event.currentTarget.value;
        setDraft(typed);
        const parsed = parseNumberInput(typed);
        if (parsed !== undefined) onChange(parsed);
      }}
      onBlur={() => setDraft(null)}
      className={cn(
        "h-8 px-2 text-right text-[13px] tabular-nums",
        invalid && "border-destructive/60",
      )}
    />
  );
}
