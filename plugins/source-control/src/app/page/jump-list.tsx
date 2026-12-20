import { Icon } from "@bb-plugins/ui/icon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@bb-plugins/ui/input-group";
import { useCallback, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useListWindow } from "./use-window.ts";

export const PICKER =
  "flex max-h-[min(26rem,60dvh,var(--radix-popover-content-available-height,60dvh))] flex-col gap-1 overflow-hidden p-2 md:w-96 md:max-w-[calc(100vw-2rem)]";

const PICKER_ROW = 44;
const sizeOf = () => PICKER_ROW;

/** Virtualized results for jumping to a file, guide section or diff line.
 * The field owns keyboard focus, including when the active row leaves the window. */
export function JumpList<T>({
  rows,
  label,
  placeholder,
  listLabel,
  empty,
  rowKey,
  title,
  current,
  onSearch,
  onPick,
  children,
}: {
  rows: readonly T[];
  label: string;
  placeholder: string;
  listLabel: string;
  empty: string;
  rowKey: (row: T) => string;
  title: (row: T) => string;
  current?: (row: T) => boolean;
  onSearch: (value: string) => void;
  onPick: (row: T) => void;
  children: (row: T) => ReactNode;
}) {
  const [index, setIndex] = useState(0);
  const active = Math.min(index, rows.length - 1);
  const id = useId();
  const [list, setList] = useState<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const keyOf = useCallback((index: number) => rowKey(rows[index]!), [rows, rowKey]);
  const win = useListWindow({ count: rows.length, sizeOf, keyOf, list, initialHeight: 352 });
  const move = (next: number) => {
    setIndex(next);
    const el = box.current;
    if (!el) return;
    const top = next * PICKER_ROW;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + PICKER_ROW > el.scrollTop + el.clientHeight)
      el.scrollTop = top + PICKER_ROW - el.clientHeight;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      !rows.length
    )
      return;
    if (event.key === "Enter") onPick(rows[active]!);
    else if (event.key === "ArrowDown") move((active + 1) % rows.length);
    else if (event.key === "ArrowUp") move((active + rows.length - 1) % rows.length);
    else return;
    event.preventDefault();
  };
  const option = (i: number) => {
    const target = rows[i]!;
    return (
      <button
        type="button"
        key={keyOf(i)}
        id={id + "-" + i}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A native option cannot show a change icon and path.
        role="option"
        aria-posinset={i + 1}
        aria-setsize={rows.length}
        aria-selected={i === active}
        aria-current={current?.(target) ? "location" : undefined}
        title={title(target)}
        tabIndex={-1}
        onClick={() => onPick(target)}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse" && active !== i) setIndex(i);
        }}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-start text-[13px] hover:bg-state-hover aria-selected:bg-state-active"
        style={{ height: PICKER_ROW }}
      >
        {children(target)}
      </button>
    );
  };
  return (
    <>
      <InputGroup className="shrink-0">
        <InputGroupInput
          type="search"
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- InputGroupInput renders the native input.
          role="combobox"
          aria-label={label}
          placeholder={placeholder}
          aria-controls={id}
          aria-expanded
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? id + "-" + active : undefined}
          onKeyDown={onKeyDown}
          onChange={(event) => {
            onSearch(event.target.value);
            setIndex(0);
            if (box.current) box.current.scrollTop = 0;
          }}
        />
        <InputGroupAddon>
          <Icon name="Search" aria-hidden />
        </InputGroupAddon>
      </InputGroup>
      <div
        ref={box}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The virtualized options need an independently scrollable list. */}
        <div id={id} role="listbox" aria-label={listLabel} ref={setList}>
          {win.items ? (
            <div className="relative" style={{ height: win.total }}>
              {win.items.map((item) => (
                <div
                  key={item.key}
                  className="absolute inset-x-0"
                  style={{ top: item.start - win.margin }}
                >
                  {option(item.index)}
                </div>
              ))}
            </div>
          ) : (
            rows.map((_, i) => option(i))
          )}
        </div>
        {rows.length === 0 ? (
          <output className="block py-6 text-center text-sm text-muted-foreground">{empty}</output>
        ) : null}
      </div>
    </>
  );
}
