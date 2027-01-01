import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@bb-plugins/ui/utils";

export interface Token {
  value: string;
  label: string;
  icon?: ReactNode;
  /** Quieter text at the row's end, such as "Every version". */
  note?: string;
  /** The label is not known yet. */
  loading?: boolean;
}

const MAX_SHOWN = 8;

/** Where a word of `text` starts with `query`, or -1. "fa" finds "Claude Fable", not "default". */
function startOf(text: string, query: string): number {
  const all = text.toLowerCase();
  for (let at = all.indexOf(query); at >= 0; at = all.indexOf(query, at + 1))
    if (at === 0 || !/[a-z0-9]/.test(all[at - 1]!)) return at;
  return -1;
}

/** The part of `label` that was typed, in the accent colour. */
function Matched({ label, query }: { label: string; query: string }) {
  const at = startOf(label, query);
  if (query === "" || at < 0) return label;
  return (
    <>
      {label.slice(0, at)}
      <span className="text-primary">{label.slice(at, at + query.length)}</span>
      {label.slice(at + query.length)}
    </>
  );
}

/**
 * A field of tags you type into, with matches listed under it. Nothing in it means anything
 * matches, which `empty` says.
 */
export function TokenField({
  label,
  empty,
  value,
  options,
  onChange,
  describe,
  free,
  disabled = false,
}: {
  label: string;
  empty: string;
  value: readonly string[];
  options: readonly Token[];
  onChange: (value: string[]) => void;
  /** How to show a value that is not among the options, such as a machine that is gone. */
  describe: (value: string) => Token;
  /** Turns text that matches no option into a value, or null to refuse it. */
  free?: (text: string) => string | null;
  disabled?: boolean;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const query = text.trim().toLowerCase();
  const matches = useMemo(() => {
    const left = options.filter((option) => !value.includes(option.value));
    const starts = (option: Token) => (option.label.toLowerCase().startsWith(query) ? 0 : 1);
    const found = left
      .filter((option) => startOf(`${option.label} ${option.value}`, query) >= 0)
      .map((option, index) => ({ option, index }))
      .sort((a, b) => starts(a.option) - starts(b.option) || a.index - b.index)
      .map(({ option }) => option)
      .slice(0, MAX_SHOWN);
    const typed = query === "" || found.length > 0 ? null : (free?.(text.trim()) ?? null);
    return typed === null ? found : [{ value: typed, label: typed }];
  }, [free, options, query, text, value]);
  const active = Math.min(at, matches.length - 1);
  const listed = open && !disabled;

  const add = (token: Token | undefined) => {
    if (token === undefined) return;
    onChange([...value, token.value]);
    setText("");
    setAt(0);
    input.current?.focus();
  };
  const remove = (gone: string) => {
    onChange(value.filter((entry) => entry !== gone));
    input.current?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      const step = event.key === "ArrowDown" ? 1 : matches.length - 1;
      if (matches.length > 0) setAt((active + step) % matches.length);
    } else if (event.key === "Enter" || (event.key === "Tab" && query !== "" && listed)) {
      if (!listed || matches.length === 0) return;
      event.preventDefault();
      add(matches[active]);
    } else if (event.key === "Backspace" && text === "" && value.length > 0) {
      onChange(value.slice(0, -1));
    } else if (event.key === "Escape" && (listed || text !== "")) {
      // bb's own Escape would leave the page.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setText("");
    }
  };

  return (
    <div className="relative flex min-h-10.5 min-w-0 items-start gap-3 border-b border-border py-1.5 last:border-b-0 max-md:min-h-12">
      <label
        htmlFor={id}
        className="flex h-7 w-20 shrink-0 items-center text-muted-foreground max-md:h-9 max-md:w-18"
      >
        {label}
      </label>
      {/* A click anywhere in the field types into it, as in any text field. */}
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div
        className="flex min-w-0 flex-1 cursor-text flex-wrap items-center gap-1.5"
        onClick={(event) => {
          if (event.target === event.currentTarget) input.current?.focus();
        }}
      >
        {value.map((entry) => {
          const token = options.find((option) => option.value === entry) ?? describe(entry);
          return (
            <span
              key={entry}
              title={token.note === undefined ? token.label : `${token.label}, ${token.note}`}
              className="flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border bg-background pl-2 text-[13px] max-md:h-9 max-md:text-sm"
            >
              {token.icon}
              {token.loading ? (
                <Skeleton className="h-3 w-14" />
              ) : (
                <span className="truncate">{token.label}</span>
              )}
              <button
                type="button"
                disabled={disabled}
                aria-label={`Remove ${token.label}`}
                onClick={() => remove(entry)}
                className="flex h-full w-6 shrink-0 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none max-md:relative max-md:w-8 max-md:after:absolute max-md:after:-inset-y-1.5 max-md:after:-inset-x-1.5"
              >
                <Icon name="X" className="size-3" aria-hidden />
              </button>
            </span>
          );
        })}
        <input
          ref={input}
          id={id}
          role="combobox"
          aria-expanded={listed}
          aria-controls={`${id}-list`}
          aria-activedescendant={
            listed && matches.length > 0 ? `${id}-${matches[active]!.value}` : undefined
          }
          aria-autocomplete="list"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          placeholder={value.length === 0 ? empty : ""}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setOpen(true);
            setAt(0);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setText("");
          }}
          onKeyDown={onKeyDown}
          className="h-7 min-w-24 flex-1 bg-transparent outline-none placeholder:text-muted-foreground max-md:h-11 max-md:text-base pointer-coarse:text-base"
        />
      </div>
      {listed && matches.length > 0 && (
        <div
          id={`${id}-list`}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a native list cannot follow the input.
          role="listbox"
          aria-label={label}
          className="absolute top-full left-23 z-20 mt-1 flex w-72 max-w-[calc(100%-5.75rem)] flex-col rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md max-md:left-0 max-md:w-full max-md:max-w-full"
        >
          {matches.map((token, index) => (
            // The input keeps focus and handles the keys; a press only picks.
            // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
            <div
              key={token.value}
              id={`${id}-${token.value}`}
              // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- as above.
              role="option"
              aria-selected={index === active}
              onPointerMove={() => setAt(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => add(token)}
              className={cn(
                "flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 max-md:min-h-11 pointer-coarse:min-h-11",
                index === active && "bg-state-active",
              )}
            >
              {token.icon}
              <span className="min-w-0 flex-1 truncate">
                <Matched label={token.label} query={query} />
              </span>
              {token.note !== undefined && (
                <span className="shrink-0 text-xs text-muted-foreground">{token.note}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
