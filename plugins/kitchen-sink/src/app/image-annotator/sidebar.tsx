import {
  memo,
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@bb-plugins/ui/button";
import { Field, FieldLabel } from "@bb-plugins/ui/field";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import { Textarea } from "@bb-plugins/ui/textarea";
import { cn } from "@bb-plugins/ui/utils";
import {
  COLOR_HEX,
  labelInk,
  MAX_COMMENT_LENGTH,
  MAX_PINS,
  MAX_TEXT_LENGTH,
  pinNumbers,
  pinsOf,
  type ColorId,
  type PinShape,
  type TextShape,
} from "./model.ts";
import { fieldRequest, type EditInTextBox, type Editor } from "./use-editor.ts";

const MAX_PROMPT_LENGTH = 4000;
const PROMPT_CLASS =
  "max-h-40 min-h-16 resize-none [field-sizing:content] pointer-coarse:text-base";
const PROMPT_PLACEHOLDER = "What should the agent do?";

export function AnnotatorSidebar({
  editor,
  prompt,
  onPromptChange,
  edit,
}: {
  editor: Editor;
  prompt: string;
  onPromptChange: (value: string) => void;
  edit: EditInTextBox | null;
}) {
  return (
    <aside
      aria-label="Comments and prompt"
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-3"
    >
      <PromptField
        value={prompt}
        onChange={onPromptChange}
        edit={
          edit &&
          ((opener) =>
            edit(
              {
                label: "Prompt",
                value: prompt,
                maxLength: MAX_PROMPT_LENGTH,
                placeholder: PROMPT_PLACEHOLDER,
                save: onPromptChange,
              },
              opener,
            ))
        }
      />
      {editor.selected?.kind === "text" ? (
        <TextField editor={editor} shape={editor.selected} edit={edit} />
      ) : null}
      <Comments editor={editor} edit={edit} />
    </aside>
  );
}

/** Rows for a field that grows with its text, for browsers without `field-sizing`. */
const rowsFor = (value: string) => Math.min(6, Math.max(2, value.split("\n").length));

/**
 * On a phone a field only shows its text: a tap opens the text box, so no keyboard rises over
 * the image. Read-only, it still reads and focuses as the field it is, and says it opens an editor.
 */
const textBoxProps = (open: (opener: HTMLElement) => void) => ({
  readOnly: true,
  inputMode: "none" as const,
  "aria-haspopup": "dialog" as const,
  onClick: (event: { currentTarget: HTMLElement }) => open(event.currentTarget),
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    open(event.currentTarget);
  },
});

/** Room for the edit glyph, and the pointer a control shows. */
const TAP_TO_EDIT = "cursor-pointer pr-9";

/** A phone's field, with an edit glyph in its corner: a tap opens the editor, not a keyboard. */
function TapToEdit({ children }: { children: ReactNode }) {
  return (
    <div className="relative">
      {children}
      <Icon
        name="Edit"
        aria-hidden
        className="pointer-events-none absolute top-2.5 right-3 size-4 text-muted-foreground"
      />
    </div>
  );
}

/** A text or comment field: shows `pending` while typing, commits on blur (and before any other edit). */
function ShapeField({
  editor,
  shape,
  number = 0,
  label,
  value,
  placeholder,
  maxLength,
  edit,
}: {
  editor: Editor;
  shape: TextShape | PinShape;
  number?: number;
  label: string;
  value: string;
  placeholder?: string;
  maxLength: number;
  edit: EditInTextBox | null;
}) {
  const { setPending, flush, fresh, setFresh, select, commitValue } = editor;
  const className = "max-h-40 min-h-11 resize-none [field-sizing:content] pointer-coarse:text-base";
  if (edit)
    return (
      <TapToEdit>
        <Textarea
          aria-label={label}
          value={value}
          rows={rowsFor(value)}
          placeholder={placeholder}
          className={cn(className, TAP_TO_EDIT)}
          onFocus={() => select(shape.id)}
          {...textBoxProps((opener) => edit(fieldRequest(shape, number, commitValue), opener))}
        />
      </TapToEdit>
    );
  return (
    <Textarea
      aria-label={label}
      value={value}
      rows={rowsFor(value)}
      maxLength={maxLength}
      placeholder={placeholder}
      ref={(node) => {
        if (fresh !== shape.id || !node || node.ownerDocument.activeElement === node) return;
        node.focus();
        node.select();
      }}
      className={className}
      onFocus={() => {
        setFresh(null);
        select(shape.id);
      }}
      onChange={(event) =>
        setPending({ id: shape.id, kind: shape.kind, value: event.currentTarget.value })
      }
      onBlur={flush}
    />
  );
}

function TextField({
  editor,
  shape,
  edit,
}: {
  editor: Editor;
  shape: TextShape;
  edit: EditInTextBox | null;
}) {
  return (
    <Field className="gap-1.5">
      <FieldLabel className="text-xs text-muted-foreground">Text</FieldLabel>
      <ShapeField
        editor={editor}
        shape={shape}
        label="Text"
        value={shape.text}
        maxLength={MAX_TEXT_LENGTH}
        edit={edit}
      />
    </Field>
  );
}

function PromptField({
  value,
  onChange,
  edit,
}: {
  value: string;
  onChange: (value: string) => void;
  /** On a phone, opens the text box for the prompt. */
  edit: ((opener: HTMLElement) => void) | null;
}) {
  const id = useId();
  return (
    <Field className="gap-1.5">
      <FieldLabel htmlFor={id} className="text-xs text-muted-foreground">
        Prompt
      </FieldLabel>
      {edit ? (
        <TapToEdit>
          <Textarea
            id={id}
            value={value}
            rows={rowsFor(value)}
            placeholder={PROMPT_PLACEHOLDER}
            className={cn(PROMPT_CLASS, TAP_TO_EDIT)}
            {...textBoxProps(edit)}
          />
        </TapToEdit>
      ) : (
        <Textarea
          id={id}
          value={value}
          rows={rowsFor(value)}
          maxLength={MAX_PROMPT_LENGTH}
          placeholder={PROMPT_PLACEHOLDER}
          className={PROMPT_CLASS}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
    </Field>
  );
}

function Comments({ editor, edit }: { editor: Editor; edit: EditInTextBox | null }) {
  const coarse = usePointerCoarse();
  const pins = pinsOf(editor.shapes);
  const numbers = pinNumbers(editor.shapes);
  return (
    <section aria-label="Comments" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-medium text-muted-foreground">Comments</h3>
      {pins.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">
          Choose the comment tool, then {coarse ? "tap" : "click"} the image to pin a numbered
          comment.
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2 p-0">
          {pins.map((pin) => (
            <PinRow
              key={pin.id}
              editor={editor}
              pin={pin}
              number={numbers.get(pin.id) ?? 0}
              selected={pin.id === editor.selected?.id}
              edit={edit}
            />
          ))}
        </ol>
      )}
      {editor.pinCount >= MAX_PINS ? (
        <p className="m-0 text-xs text-muted-foreground">
          That's the most comments one image can carry ({MAX_PINS}).
        </p>
      ) : null}
    </section>
  );
}

function PinRow({
  editor,
  pin,
  number,
  selected,
  edit,
}: {
  editor: Editor;
  pin: PinShape;
  number: number;
  selected: boolean;
  edit: EditInTextBox | null;
}) {
  // A pin selected on the image brings its row into view; the panel may be scrolled away from it.
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return (
    <li ref={row} className="flex items-start gap-2" aria-current={selected || undefined}>
      <PinBadge color={pin.color} number={number} selected={selected} />
      <div className="min-w-0 flex-1">
        <ShapeField
          editor={editor}
          shape={pin}
          number={number}
          label={`Comment ${number}`}
          value={pin.comment}
          placeholder="Comment"
          maxLength={MAX_COMMENT_LENGTH}
          edit={edit}
        />
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="shrink-0 pointer-coarse:size-11"
        aria-label={`Delete comment ${number}`}
        onClick={() => editor.remove(pin.id)}
      >
        <Icon name="Trash2" aria-hidden />
      </Button>
    </li>
  );
}

/** A comment's number in its pin's colour, ringed while its pin is selected. */
const PinBadge = memo(function PinBadge({
  color,
  number,
  selected,
}: {
  color: ColorId;
  number: number;
  selected: boolean;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "mt-2 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold",
        selected && "ring-2 ring-ring ring-offset-2 ring-offset-popover",
      )}
      style={{ background: COLOR_HEX[color], color: labelInk(color) }}
    >
      {number}
    </span>
  );
});
