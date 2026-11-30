import { experimental_ShortcutHint as ShortcutHint } from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";
import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Separator } from "@bb-plugins/ui/separator";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { COLOR_HEX, COLOR_LABEL, COLORS, type ColorId } from "./model.ts";
import type { Tool } from "./gesture.ts";
import type { Editor } from "./use-editor.ts";

/** The text tool's glyph (Lucide "Type"), which bb's icon set lacks. */
export const TEXT_GLYPH = "M4 7V4h16v3 M9 20h6 M12 4v16";

/** Lucide paths for the two tools bb has no icon for. */
export function Glyph({ d }: { d: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={d} />
    </svg>
  );
}

const TOOLS: readonly { id: Tool; label: string; key: string; glyph: ReactNode }[] = [
  {
    id: "select",
    label: "Select and move",
    key: "V",
    glyph: (
      <Glyph d="M4.04 4.66a.5.5 0 0 1 .62-.62l15.5 5.5a.5.5 0 0 1-.03.95l-6.48 1.87a2 2 0 0 0-1.36 1.36l-1.87 6.48a.5.5 0 0 1-.95.03z" />
    ),
  },
  { id: "rect", label: "Rectangle", key: "R", glyph: <Icon name="Square" aria-hidden /> },
  { id: "text", label: "Text", key: "T", glyph: <Glyph d={TEXT_GLYPH} /> },
  {
    id: "pin",
    label: "Numbered comment",
    key: "C",
    glyph: <Icon name="MessageSquare" aria-hidden />,
  },
];

const APPLE =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** A shortcut as this platform writes it: `⌘Z` on Apple devices, `Ctrl+Z` elsewhere. */
function shortcut(key: string, { mod = false, shift = false } = {}) {
  const modifier = APPLE ? "Meta" : "Control";
  const parts = [...(shift ? ["Shift"] : []), ...(mod ? [modifier] : []), key];
  const label = APPLE
    ? `${shift ? "⇧" : ""}${mod ? "⌘" : ""}${key}`
    : [...(mod ? ["Ctrl"] : []), ...(shift ? ["Shift"] : []), key].join("+");
  return { ariaKeyshortcuts: parts.join("+"), label };
}

const UNDO = shortcut("Z", { mod: true });
const REDO = shortcut("Z", { mod: true, shift: true });
const DELETE = { ariaKeyshortcuts: "Delete", label: APPLE ? "⌫" : "Del" };

export function Toolbar({ editor }: { editor: Editor }) {
  const { tool, setTool, history, edit, selected, remove, color, recolor } = editor;
  return (
    <TooltipProvider delayDuration={400}>
      <div
        role="toolbar"
        aria-label="Annotation tools"
        className="flex min-w-0 flex-wrap items-center justify-center gap-1"
      >
        {TOOLS.map((entry) => (
          <ToolButton
            key={entry.id}
            label={entry.label}
            hint={shortcut(entry.key)}
            pressed={tool === entry.id}
            onClick={() => setTool(entry.id)}
          >
            {entry.glyph}
          </ToolButton>
        ))}
        <Separator orientation="vertical" className="mx-1 h-6" />
        <ToolButton
          label="Undo"
          hint={UNDO}
          disabled={history.past.length === 0}
          onClick={() => edit({ type: "undo" })}
        >
          <Icon name="ArrowTurnBackward" aria-hidden />
        </ToolButton>
        <ToolButton
          label="Redo"
          hint={REDO}
          disabled={history.future.length === 0}
          onClick={() => edit({ type: "redo" })}
        >
          <Icon name="ArrowTurnForward" aria-hidden />
        </ToolButton>
        <ToolButton
          label="Delete selected"
          hint={DELETE}
          disabled={!selected}
          onClick={() => selected && remove(selected.id)}
        >
          <Icon name="Trash2" aria-hidden />
        </ToolButton>
        <Swatches color={selected?.color ?? color} onColor={recolor} />
      </div>
    </TooltipProvider>
  );
}

/** An icon button with its name and shortcut in a tooltip; 36px with a mouse, 44px on touch. */
function ToolButton({
  label,
  hint,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  hint: { ariaKeyshortcuts: string; label: string };
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          // Grey at rest, so the pressed tool's ink and fill stand out.
          tone="muted"
          size="icon"
          className="pointer-coarse:size-11"
          aria-label={label}
          aria-pressed={pressed}
          aria-keyshortcuts={hint.ariaKeyshortcuts}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {label} <ShortcutHint shortcut={hint} />
      </TooltipContent>
    </Tooltip>
  );
}

/** The colour of the selected mark, or of new marks when nothing is selected. */
function Swatches({ color, onColor }: { color: ColorId; onColor: (color: ColorId) => void }) {
  return (
    <fieldset className="m-0 flex min-w-0 items-center gap-1 border-0 p-0">
      <legend className="sr-only">Colour</legend>
      {COLORS.map((id) => (
        <label
          key={id}
          className="relative flex size-9 cursor-pointer items-center justify-center rounded-full pointer-coarse:size-11"
        >
          <input
            type="radio"
            name="annotation-colour"
            value={id}
            checked={color === id}
            onChange={() => onColor(id)}
            aria-label={COLOR_LABEL[id]}
            className="peer sr-only"
          />
          <span
            aria-hidden
            className="size-5 rounded-full border border-border peer-checked:ring-2 peer-checked:ring-ring peer-checked:ring-offset-2 peer-checked:ring-offset-background peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-ring pointer-coarse:size-6"
            style={{ background: COLOR_HEX[id] }}
          />
        </label>
      ))}
    </fieldset>
  );
}
