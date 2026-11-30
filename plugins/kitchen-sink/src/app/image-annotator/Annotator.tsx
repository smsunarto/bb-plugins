import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  experimental_ShortcutHint as ShortcutHint,
  ThreadTitle,
  useBbContext,
  useComposers,
  useSdk,
  useSidebarSplitLayout,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { Button } from "../components/ui/button.tsx";
import { Field, FieldLabel } from "../components/ui/field.tsx";
import { usePointerCoarse } from "../components/ui/hooks/use-pointer-coarse.ts";
import { Icon } from "../components/ui/icon.tsx";
import { Separator } from "../components/ui/separator.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { Textarea } from "../components/ui/textarea.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip.tsx";
import { usePortalScopeProps } from "../lib/portal-scope.ts";
import { cn } from "../lib/utils.ts";
import { ImageSourceError, loadImageBlob } from "./image-source.ts";
import {
  clampShape,
  COLOR_HEX,
  COLOR_LABEL,
  COLORS,
  EMPTY_HISTORY,
  historyReducer,
  labelInk,
  MAX_COMMENT_LENGTH,
  MAX_PINS,
  MAX_TEXT_LENGTH,
  moveShape,
  pinNumbers,
  pinsOf,
  type ColorId,
  type PinShape,
  type Shape,
  type Size,
  type TextShape,
} from "./model.ts";
import { imageName } from "./prompt.ts";
import { canvasMeasure } from "./render-png.ts";
import {
  annotateRequest,
  closeAnnotator,
  setAnnotateTarget,
  subscribeAnnotateRequest,
  type AnnotateRequest,
} from "./request.ts";
import { sendAnnotation } from "./send.ts";
import { shapeFor, Stage, type StageIntent, type Tool } from "./Stage.tsx";
import {
  handleEditorBack,
  releaseTextBoxHistory,
  TextBox,
  type TextBoxRequest,
} from "./TextBox.tsx";
import { isTyping } from "./typing.ts";

type ThreadComposer = PluginComposerApi & { scope: { kind: "thread"; threadId: string } };

/**
 * The thread an annotation goes to: the focused split pane's thread, else the
 * route's. Null on Home, settings and other pages with no thread, where
 * Annotate is not offered.
 */
function useTargetThread(): string | null {
  const layout = useSidebarSplitLayout();
  const { threadId } = useBbContext();
  return layout?.panes.find((pane) => pane.isFocused)?.threadId ?? threadId ?? null;
}

/** The target thread's composer. Composers change on every keystroke, so only the open editor reads them. */
function useTargetComposer(threadId: string | null): ThreadComposer | null {
  const composers = useComposers();
  return (
    composers.find(
      (composer): composer is ThreadComposer =>
        composer.scope.kind === "thread" && composer.scope.threadId === threadId,
    ) ?? null
  );
}

/** The app overlay: publishes where an annotation would go, and shows the annotator for the current request. */
export function AnnotatorOverlay() {
  const threadId = useTargetThread();
  useEffect(() => setAnnotateTarget(threadId), [threadId]);
  useEffect(() => () => setAnnotateTarget(null), []);
  const request = useSyncExternalStore(subscribeAnnotateRequest, annotateRequest, () => null);
  return request ? <Annotator key={request.id} request={request} threadId={threadId} /> : null;
}

type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly blob: Blob; readonly url: string; readonly image: Size }
  | { readonly state: "failed"; readonly message: string };

/** The image's bytes and size, read once; the read stops and the object URL is revoked on unmount. */
function useImage(src: string): Loaded {
  const sdk = useSdk();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    // A read that outlives its image must not overwrite the next one.
    const settle = (next: Loaded) => {
      if (!controller.signal.aborted) setLoaded(next);
    };
    void (async () => {
      try {
        const blob = await loadImageBlob(src, {
          attachments: sdk.projects.attachments,
          origin: location.origin,
          signal: controller.signal,
        });
        const bitmap = await createImageBitmap(blob);
        const image = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        if (controller.signal.aborted) return;
        // `blob` is a sniffed raster (never SVG), so its object URL runs nothing.
        url = URL.createObjectURL(blob);
        settle({ state: "ready", blob, url, image });
      } catch (error) {
        const message =
          error instanceof ImageSourceError ? error.message : "Couldn't open this image";
        settle({ state: "failed", message });
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sdk, src]);
  return loaded;
}

/** A field's value while the user types, applied to the document only on commit. */
interface Pending {
  readonly id: string;
  readonly kind: "text" | "pin";
  readonly value: string;
}

const withValue = (shape: Shape, value: string): Shape =>
  shape.kind === "text"
    ? { ...shape, text: value }
    : shape.kind === "pin"
      ? { ...shape, comment: value }
      : shape;

/**
 * The document, the selection and the drawing settings.
 *
 * Typing in a text or comment field is held in `pending` and shown at once;
 * it becomes one undo step when the field blurs or, before that, when any
 * other edit or the send starts. So nothing typed is lost to a browser that
 * keeps focus in the field when a button is pressed (WebKit) or to a press on
 * the image that unmounts the field before its blur.
 */
function useEditor(image: Size | null) {
  const [history, dispatch] = useReducer(historyReducer, EMPTY_HISTORY);
  const [tool, setTool] = useState<Tool>("rect");
  const [color, setColor] = useState<ColorId>("red");
  const [selectedId, select] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  /** A text or pin just placed, whose field (or, on a phone, the text box) takes focus. */
  const [fresh, setFresh] = useState<string | null>(null);

  const shapes = useMemo(
    () =>
      pending === null
        ? history.present
        : history.present.map((shape) =>
            shape.id === pending.id ? withValue(shape, pending.value) : shape,
          ),
    [history.present, pending],
  );
  const selected = shapes.find((shape) => shape.id === selectedId) ?? null;

  const pinCount = pinsOf(history.present).length;
  // Read by the stable callbacks below, which run in event handlers after render.
  const latest = useRef({ pending, image, color, pinCount });
  useLayoutEffect(() => {
    latest.current = { pending, image, color, pinCount };
  });

  /** A field's value as one undo step, kept inside the image; emptied text is removed. */
  const commit = useCallback((field: Pending) => {
    const { image: size } = latest.current;
    if (field.kind === "text" && !field.value.trim()) {
      dispatch({ type: "delete", id: field.id });
      return;
    }
    dispatch({
      type: "change",
      id: field.id,
      change: (shape) => {
        const next = withValue(shape, field.value);
        return size ? clampShape(next, size, canvasMeasure) : next;
      },
    });
  }, []);

  const flush = useCallback(() => {
    const field = latest.current.pending;
    if (field === null) return;
    latest.current = { ...latest.current, pending: null };
    setPending(null);
    commit(field);
  }, [commit]);

  const edit = useCallback(
    (action: Parameters<typeof dispatch>[0]) => {
      flush();
      dispatch(action);
    },
    [flush],
  );

  const onIntent = useCallback(
    (intent: StageIntent) => {
      flush();
      const { image: size, color: ink, pinCount: pins } = latest.current;
      if (intent.type === "select") return select(intent.id);
      if (!size) return;
      if (intent.type === "place" && intent.kind === "pin" && pins >= MAX_PINS) return;
      if (intent.type === "move") {
        dispatch({
          type: "change",
          id: intent.id,
          change: (shape) => moveShape(shape, intent.by, size, canvasMeasure),
        });
        return;
      }
      const shape = shapeFor(intent, ink, size, crypto.randomUUID());
      if (!shape) return;
      dispatch({ type: "add", shape: clampShape(shape, size, canvasMeasure) });
      select(shape.id);
      if (shape.kind !== "rect") setFresh(shape.id);
    },
    [flush],
  );

  /** A field's new value from the text box, committed as a blur commits typing. */
  const commitValue = useCallback(
    (field: Pending) => {
      flush();
      commit(field);
    },
    [flush, commit],
  );

  const remove = useCallback(
    (id: string) => {
      flush();
      dispatch({ type: "delete", id });
      select((current) => (current === id ? null : current));
    },
    [flush],
  );

  const recolor = useCallback(
    (next: ColorId) => {
      setColor(next);
      if (selectedId === null) return;
      edit({ type: "change", id: selectedId, change: (shape) => ({ ...shape, color: next }) });
    },
    [edit, selectedId],
  );

  const chooseTool = useCallback(
    (next: Tool) => {
      flush();
      setTool(next);
    },
    [flush],
  );

  return {
    history,
    shapes,
    edit,
    flush,
    tool,
    setTool: chooseTool,
    color,
    recolor,
    selected,
    select,
    remove,
    commitValue,
    onIntent,
    pending,
    setPending,
    fresh,
    setFresh,
    pinCount,
  };
}
type Editor = ReturnType<typeof useEditor>;

const TOOL_KEYS: Readonly<Record<string, Tool>> = { v: "select", r: "rect", t: "text", c: "pin" };

/** Shortcuts outside text fields, and Escape's steps back before it discards. */
function useEditorKeys(editor: Editor, prompt: string) {
  const { history, edit, selected, select, remove, setTool } = editor;
  /** The work Escape or back last warned about; editing again makes it a new warning. */
  const [warned, setWarned] = useState<{
    history: unknown;
    prompt: string;
    by: DiscardBy;
  } | null>(null);
  const dirty = history.present.length > 0 || prompt.trim().length > 0;
  const confirming = warned?.history === history && warned.prompt === prompt;
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.defaultPrevented || isTyping(event.target)) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    let action: (() => void) | null = null;
    if (mod && key === "z") action = () => edit({ type: event.shiftKey ? "redo" : "undo" });
    else if (mod && key === "y") action = () => edit({ type: "redo" });
    else if ((event.key === "Delete" || event.key === "Backspace") && selected)
      action = () => remove(selected.id);
    else if (!mod && !event.altKey && TOOL_KEYS[key]) action = () => setTool(TOOL_KEYS[key]!);
    if (!action) return;
    event.preventDefault();
    action();
  };
  /** Escape leaves the field, then the selection, then asks once before discarding work. */
  const onEscape = (event: KeyboardEvent) => {
    const active = document.activeElement;
    // Back to the editor, not <body>, so its shortcuts and undo keep working.
    if (isTyping(active)) (active as HTMLElement).closest<HTMLElement>('[role="dialog"]')?.focus();
    else if (selected) select(null);
    else if (dirty && !confirming) setWarned({ history, prompt, by: "escape" });
    else return;
    event.preventDefault();
  };
  /** Back, on a phone with no text box open: asks once, as Escape does. Returns whether to stay open. */
  const onBack = () => {
    if (!dirty || confirming) return false;
    setWarned({ history, prompt, by: "back" });
    return true;
  };
  return { onKeyDown, onEscape, onBack, warnedBy: confirming ? warned.by : null };
}

/** Where to upload: the route's project for the route's thread, else the thread's own. */
function useProjectOf() {
  const sdk = useSdk();
  const { threadId, projectId } = useBbContext();
  return useCallback(
    async (target: string) =>
      target === threadId && projectId
        ? projectId
        : (await sdk.threads.get({ threadId: target })).projectId,
    [sdk, threadId, projectId],
  );
}

function Annotator({ request, threadId }: { request: AnnotateRequest; threadId: string | null }) {
  const target = useTargetComposer(threadId);
  const sdk = useSdk();
  const projectOf = useProjectOf();
  const scope = usePortalScopeProps();
  const loaded = useImage(request.src);
  const editor = useEditor(loaded.state === "ready" ? loaded.image : null);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState<AbortController | null>(null);
  const keys = useEditorKeys(editor, prompt);
  const sentTo = useRef<PluginComposerApi | null>(null);
  /** On a phone, typing happens in a full-screen text box, never over the image and the sheet. */
  const phone = usePointerCoarse();
  const root = useRef<HTMLDivElement>(null);
  const textBox = useTextBox(editor, phone, root);
  const name = imageName(request.src, request.alt, location.href);

  // Closing (Cancel, Escape, another image) stops an add still in flight.
  useEffect(() => () => sending?.abort(), [sending]);
  useEditorBack(keys.onBack, request.id);

  const send = async () => {
    if (loaded.state !== "ready" || !target || sending) return;
    editor.flush();
    const controller = new AbortController();
    setSending(controller);
    try {
      const added = await sendAnnotation({
        source: loaded.blob,
        image: loaded.image,
        name,
        // What the user sees, typing included and kept inside the image; an emptied text mark is dropped.
        shapes: editor.shapes
          .filter((shape) => shape.kind !== "text" || shape.text.trim())
          .map((shape) => clampShape(shape, loaded.image, canvasMeasure)),
        prompt,
        composer: target,
        projectId: () => projectOf(target.scope.threadId),
        upload: (projectId, png, filename) =>
          sdk.projects.attachments.upload({
            projectId,
            clientFile: png,
            filename,
            mimeType: "image/png",
          }),
        signal: controller.signal,
      });
      if (!added) return;
      sentTo.current = target;
      closeAnnotator(request.id);
    } catch (error) {
      if (controller.signal.aborted) return;
      setSending(null);
      toast.error("Couldn't add the image to the composer", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const ready = loaded.state === "ready";
  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => (open ? undefined : closeAnnotator(request.id))}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          {...scope}
          // Radix leaves this off; other plugins' key handlers (vimium) read it to stand aside.
          aria-modal="true"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // Focus the editor itself, so its shortcuts work and no button starts out ringed.
            event.preventDefault();
            (event.currentTarget as HTMLElement).focus();
          }}
          // Only Cancel, Esc and Add close the editor; a stray press outside it keeps the work.
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (!textBox.open) return keys.onEscape(event);
            event.preventDefault();
            textBox.close();
          }}
          onKeyDown={keys.onKeyDown}
          onCloseAutoFocus={(event) => {
            // After Add to composer, the caret goes to the composer, not back to the thumbnail.
            if (!sentTo.current) return;
            event.preventDefault();
            sentTo.current.focus();
          }}
          ref={root}
          // bb sets --bb-shell-height to the space above a phone keyboard, which the text box fills.
          className="fixed inset-x-0 top-0 z-50 flex h-[var(--bb-shell-height,100dvh)] flex-col bg-background text-foreground outline-none"
        >
          <DialogPrimitive.Title className="sr-only">Annotate {name}</DialogPrimitive.Title>
          {/* The text box covers the editor; nothing behind it takes focus or clicks. */}
          <header
            inert={textBox.open || undefined}
            className="flex shrink-0 flex-col gap-2 border-b border-border pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-2 pl-[max(0.75rem,env(safe-area-inset-left))] min-[900px]:flex-row min-[900px]:items-center min-[900px]:gap-4"
          >
            <div className="flex min-w-0 items-center gap-2 min-[900px]:order-last min-[900px]:ml-auto">
              <Button
                variant="outline"
                className="shrink-0 pointer-coarse:h-11"
                onClick={() => closeAnnotator(request.id)}
              >
                Cancel
              </Button>
              <TargetLine target={target} />
              <Button
                className="shrink-0 pointer-coarse:h-11"
                disabled={!ready || !target || sending !== null}
                onClick={() => void send()}
              >
                {sending ? <Spinner /> : null}
                {sending ? "Adding…" : "Add to composer"}
              </Button>
            </div>
            <Toolbar editor={editor} />
          </header>
          {keys.warnedBy ? <DiscardWarning by={keys.warnedBy} /> : null}
          <div
            inert={textBox.open || undefined}
            className="flex min-h-0 flex-1 flex-col min-[900px]:flex-row"
          >
            <div className="flex min-h-16 min-w-0 flex-1 bg-surface-recessed p-3 min-[900px]:p-6">
              <StageArea loaded={loaded} alt={request.alt} editor={editor} />
            </div>
            <aside
              aria-label="Comments and prompt"
              className="flex shrink-0 flex-col gap-4 overflow-y-auto overscroll-contain border-t border-border pt-3 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] pl-[max(0.75rem,env(safe-area-inset-left))] max-[899px]:max-h-[45%] min-[900px]:w-80 min-[900px]:border-t-0 min-[900px]:border-l min-[900px]:p-4"
            >
              {editor.selected?.kind === "text" ? (
                <TextField editor={editor} shape={editor.selected} edit={textBox.edit} />
              ) : null}
              <Comments editor={editor} edit={textBox.edit} />
              <PromptField
                value={prompt}
                onChange={setPrompt}
                edit={
                  textBox.edit &&
                  ((opener) =>
                    textBox.edit?.(
                      {
                        label: "Prompt",
                        value: prompt,
                        maxLength: MAX_PROMPT_LENGTH,
                        placeholder: PROMPT_PLACEHOLDER,
                        save: setPrompt,
                      },
                      opener,
                    ))
                }
              />
            </aside>
          </div>
          {textBox.request ? <TextBox request={textBox.request} onClose={textBox.close} /> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Once a text box took a history entry, back with no box open closes the editor, asking first. */
function useEditorBack(onBack: () => boolean, requestId: number) {
  // Registered after every render, so back reads this render's work.
  useEffect(() =>
    handleEditorBack(() => {
      if (onBack()) return true;
      closeAnnotator(requestId);
      return false;
    }),
  );
}

/** What asked to discard the work, which the warning tells the user to repeat. */
type DiscardBy = "escape" | "back";

/**
 * Names the key that raised it: Escape never leaves the page, but back does once the editor
 * holds no history entry, so a warning Escape raised must not send the user to back.
 */
function DiscardWarning({ by }: { by: DiscardBy }) {
  return (
    <p
      role="alert"
      className="m-0 shrink-0 border-b border-border bg-muted px-3 py-2 text-sm text-foreground"
    >
      {by === "back"
        ? "Go back again or tap Cancel to discard your annotations."
        : "Press Esc again or Cancel to discard your annotations."}
    </p>
  );
}

/** Opens the text box for a field, and gives focus back to `opener` when it closes. */
type EditInTextBox = (request: TextBoxRequest, opener: HTMLElement | null) => void;

/**
 * The phone's text box: which field it edits, and the field to give focus back to. A mark just
 * placed opens it at once, as a desktop focuses the mark's field. Null `edit` off phones.
 */
function useTextBox(editor: Editor, phone: boolean, root: RefObject<HTMLElement | null>) {
  const [opened, setOpened] = useState<TextBoxRequest | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { fresh, setFresh, shapes, commitValue } = editor;
  useEffect(() => releaseTextBoxHistory, []);
  const placed = phone && fresh !== null ? shapes.find((shape) => shape.id === fresh) : undefined;
  const request =
    opened ??
    (placed?.kind === "text" || placed?.kind === "pin"
      ? fieldRequest(placed, pinNumbers(shapes).get(placed.id) ?? 0, commitValue, true)
      : null);

  const edit = useCallback<EditInTextBox>((next, from) => {
    opener.current = from;
    setOpened(next);
  }, []);

  const close = useCallback(() => {
    setOpened(null);
    setFresh(null);
    const from = opener.current;
    opener.current = null;
    // Back to the field that opened it, else to the editor, so its shortcuts keep working.
    requestAnimationFrame(() => {
      if (from?.isConnected) from.focus();
      else root.current?.focus();
    });
  }, [root, setFresh]);

  return { open: request !== null, request, edit: phone ? edit : null, close };
}

/** The text box request for a mark's text or comment. */
function fieldRequest(
  shape: TextShape | PinShape,
  number: number,
  commit: (field: Pending) => void,
  placed = false,
): TextBoxRequest {
  const save = (value: string) => commit({ id: shape.id, kind: shape.kind, value });
  return shape.kind === "text"
    ? { label: "Text", value: shape.text, maxLength: MAX_TEXT_LENGTH, selectAll: placed, save }
    : {
        label: `Comment ${number}`,
        value: shape.comment,
        maxLength: MAX_COMMENT_LENGTH,
        placeholder: "Comment",
        save,
      };
}

function StageArea({ loaded, alt, editor }: { loaded: Loaded; alt: string; editor: Editor }) {
  if (loaded.state === "failed") {
    return (
      <div
        role="alert"
        className="m-auto flex max-w-sm flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center text-sm text-card-foreground"
      >
        <Icon name="AlertCircle" className="size-6 text-muted-foreground" aria-hidden />
        <p className="m-0">{loaded.message}</p>
      </div>
    );
  }
  if (loaded.state === "loading") {
    return (
      <output className="m-auto flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
        <Spinner />
        Loading image…
      </output>
    );
  }
  return (
    <Stage
      url={loaded.url}
      image={loaded.image}
      alt={alt}
      shapes={editor.shapes}
      selectedId={editor.selected?.id ?? null}
      tool={editor.tool}
      color={editor.color}
      onIntent={editor.onIntent}
    />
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

const MAX_PROMPT_LENGTH = 4000;
const PROMPT_CLASS =
  "max-h-40 min-h-16 resize-none [field-sizing:content] pointer-coarse:text-base";
const PROMPT_PLACEHOLDER = "What should the agent do?";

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
  const pins = pinsOf(editor.shapes);
  const numbers = pinNumbers(editor.shapes);
  return (
    <section aria-label="Comments" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-medium text-muted-foreground">Comments</h3>
      {pins.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">
          Pick the comment tool and tap the image to pin a numbered comment.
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
  return (
    <li className={cn("flex items-start gap-2 rounded-md p-1", selected && "bg-muted")}>
      <PinBadge color={pin.color} number={number} />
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

const PinBadge = memo(function PinBadge({ color, number }: { color: ColorId; number: number }) {
  return (
    <span
      aria-hidden
      className="mt-2 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold"
      style={{ background: COLOR_HEX[color], color: labelInk(color) }}
    >
      {number}
    </span>
  );
});

/** Lucide paths for the two tools bb has no icon for. */
function Glyph({ d }: { d: string }) {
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
  { id: "text", label: "Text", key: "T", glyph: <Glyph d="M4 7V4h16v3 M9 20h6 M12 4v16" /> },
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

function Toolbar({ editor }: { editor: Editor }) {
  const { tool, setTool, history, edit, selected, remove, color, recolor } = editor;
  return (
    <TooltipProvider delayDuration={400}>
      <div
        role="toolbar"
        aria-label="Annotation tools"
        className="flex min-w-0 flex-wrap items-center gap-1"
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
            className="size-5 rounded-full border border-border peer-checked:ring-2 peer-checked:ring-ring peer-checked:ring-offset-2 peer-checked:ring-offset-background peer-focus-visible:outline-2 peer-focus-visible:outline-ring pointer-coarse:size-6"
            style={{ background: COLOR_HEX[id] }}
          />
        </label>
      ))}
    </fieldset>
  );
}

function TargetLine({ target }: { target: ThreadComposer | null }) {
  return (
    <p className="m-0 flex min-w-0 flex-1 items-center gap-1 text-sm text-muted-foreground min-[900px]:max-w-72 min-[900px]:flex-initial">
      {target ? (
        <>
          <span className="shrink-0">To</span>
          <span className="min-w-0 truncate font-medium text-foreground">
            <ThreadTitle threadId={target.scope.threadId} />
          </span>
        </>
      ) : (
        <span className="truncate">Open the thread to send this image.</span>
      )}
    </p>
  );
}
