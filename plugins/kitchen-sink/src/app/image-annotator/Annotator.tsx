import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  ThreadTitle,
  useBbContext,
  useComposers,
  useSdk,
  useSidebarSplitLayout,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { Button } from "../components/ui/button.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { Textarea } from "../components/ui/textarea.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../components/ui/tooltip.tsx";
import { usePortalScopeProps } from "../lib/portal-scope.ts";
import { cn } from "../lib/utils.ts";
import { useKitchenSinkRpc } from "../rpc.ts";
import { ImageSourceError, imageName, loadImageBlob } from "./image-source.ts";
import {
  COLOR_LABEL,
  COLOR_VARIABLE,
  COLORS,
  EMPTY_HISTORY,
  historyReducer,
  pinNumber,
  pinsOf,
  type ColorId,
  type HistoryAction,
  type Shape,
  type Size,
} from "./model.ts";
import { resolvePalette } from "./render-png.ts";
import {
  annotateRequest,
  closeAnnotator,
  subscribeAnnotateRequest,
  type AnnotateRequest,
} from "./request.ts";
import { sendAnnotation } from "./send.ts";
import { shapeFor, Stage, type StageIntent, type Tool } from "./Stage.tsx";

/** The app overlay: the annotator for the current request, or nothing. */
export function AnnotatorOverlay() {
  const request = useSyncExternalStore(subscribeAnnotateRequest, annotateRequest, () => null);
  return request ? <Annotator key={request.id} request={request} /> : null;
}

type Loaded =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly blob: Blob; readonly url: string; readonly image: Size }
  | { readonly state: "failed"; readonly message: string };

/** The image's bytes and size, read once; the object URL is revoked on unmount. */
function useImage(src: string): Loaded {
  const sdk = useSdk();
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  useEffect(() => {
    let live = true;
    let url: string | null = null;
    void (async () => {
      try {
        const blob = await loadImageBlob(src, {
          attachments: sdk.projects.attachments,
          origin: location.origin,
        });
        const bitmap = await createImageBitmap(blob);
        const image = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
        if (!live) return;
        url = URL.createObjectURL(blob);
        setLoaded({ state: "ready", blob, url, image });
      } catch (error) {
        if (!live) return;
        const message =
          error instanceof ImageSourceError ? error.message : "Couldn't open this image";
        setLoaded({ state: "failed", message });
      }
    })();
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [sdk, src]);
  return loaded;
}

type ThreadComposer = PluginComposerApi & { scope: { kind: "thread"; threadId: string } };

/**
 * The thread composers on screen, and the one to send to: the thread of the
 * pane the image came from, else the focused pane's, else the route's.
 */
function useTargetComposer(paneId: string | null) {
  const layout = useSidebarSplitLayout();
  const { threadId: routeThreadId } = useBbContext();
  const composers = useComposers().filter(
    (composer): composer is ThreadComposer => composer.scope.kind === "thread",
  );
  const pane = layout?.panes.find((candidate) =>
    paneId ? candidate.paneId === paneId : candidate.isFocused,
  );
  const [chosen, choose] = useState<string | null>(null);
  const threadId = chosen ?? pane?.threadId ?? routeThreadId;
  const composer = composers.find((candidate) => candidate.scope.threadId === threadId) ?? null;
  return { composers, composer, choose };
}
type Target = ReturnType<typeof useTargetComposer>;

/** The document, the selection and the drawing settings. */
function useEditor(image: Size | null) {
  const [history, dispatch] = useReducer(historyReducer, EMPTY_HISTORY);
  const [tool, setTool] = useState<Tool>("rect");
  const [color, setColor] = useState<ColorId>("red");
  const [selectedId, select] = useState<string | null>(null);
  /** A text or pin just placed, whose field takes focus once it renders. */
  const [fresh, setFresh] = useState<string | null>(null);
  const shapes = history.present;
  const selected = shapes.find((shape) => shape.id === selectedId) ?? null;

  const onIntent = useCallback(
    (intent: StageIntent) => {
      if (intent.type === "select") return select(intent.id);
      if (intent.type === "move") return dispatch(intent);
      const shape = image ? shapeFor(intent, color, image, crypto.randomUUID()) : null;
      if (!shape) return;
      dispatch({ type: "add", shape });
      select(shape.id);
      if (shape.kind !== "rect") setFresh(shape.id);
    },
    [color, image],
  );
  const remove = useCallback((id: string) => {
    dispatch({ type: "delete", id });
    select((current) => (current === id ? null : current));
  }, []);
  const recolor = (next: ColorId) => {
    setColor(next);
    if (selected && selected.color !== next)
      dispatch({ type: "update", shape: { ...selected, color: next } });
  };
  return {
    history,
    shapes,
    dispatch,
    tool,
    setTool,
    color,
    recolor,
    selected,
    select,
    remove,
    onIntent,
    fresh,
    setFresh,
  };
}
type Editor = ReturnType<typeof useEditor>;

const isTyping = (target: EventTarget | null) =>
  (target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable=true]") !=
  null;

const TOOL_KEYS: Readonly<Record<string, Tool>> = { v: "select", r: "rect", t: "text", c: "pin" };

/** Shortcuts outside text fields, and Escape's steps back before it discards. */
function useEditorKeys(editor: Editor, dirty: boolean) {
  const [confirming, setConfirming] = useState(false);
  const { dispatch, selected, select, remove, setTool } = editor;
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.defaultPrevented || isTyping(event.target)) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    let action: (() => void) | null = null;
    if (mod && key === "z") action = () => dispatch({ type: event.shiftKey ? "redo" : "undo" });
    else if (mod && key === "y") action = () => dispatch({ type: "redo" });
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
    if (isTyping(active)) (active as HTMLElement).blur();
    else if (selected) select(null);
    else if (dirty && !confirming) setConfirming(true);
    else return;
    event.preventDefault();
  };
  return { onKeyDown, onEscape, confirming };
}

function Annotator({ request }: { request: AnnotateRequest }) {
  const sdk = useSdk();
  const rpc = useKitchenSinkRpc();
  const scope = usePortalScopeProps();
  const loaded = useImage(request.src);
  const target = useTargetComposer(request.paneId);
  const editor = useEditor(loaded.state === "ready" ? loaded.image : null);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const keys = useEditorKeys(editor, editor.shapes.length > 0 || prompt.trim().length > 0);
  const content = useRef<HTMLDivElement>(null);
  const sentTo = useRef<PluginComposerApi | null>(null);
  const name = imageName(request.src, request.alt, location.href);
  /** The text field's uncommitted value, drawn on the image while the user types. */
  const [typing, setTyping] = useState<{ id: string; text: string } | null>(null);
  const shown = useMemo(
    () =>
      typing === null
        ? editor.shapes
        : editor.shapes.map((shape) =>
            shape.id === typing.id && shape.kind === "text"
              ? { ...shape, text: typing.text }
              : shape,
          ),
    [editor.shapes, typing],
  );

  const send = async () => {
    const composer = target.composer;
    if (loaded.state !== "ready" || !composer || sending) return;
    setSending(true);
    try {
      const thread = await sdk.threads.get({ threadId: composer.scope.threadId });
      await sendAnnotation({
        source: loaded.blob,
        image: loaded.image,
        name,
        shapes: editor.shapes,
        palette: resolvePalette(content.current ?? document.documentElement),
        prompt,
        composer,
        upload: (png, filename) =>
          sdk.projects.attachments.upload({
            projectId: thread.projectId,
            clientFile: png,
            filename,
            mimeType: "image/png",
          }),
        describe: async (input) => (await rpc.call("imageAnnotationPrompt", input)).text,
      });
      sentTo.current = composer;
      closeAnnotator();
    } catch (error) {
      setSending(false);
      toast.error("Couldn't add the image to the composer", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => (open ? undefined : closeAnnotator())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          {...scope}
          className="fixed inset-0 z-50 bg-black/70 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
        />
        <DialogPrimitive.Content
          {...scope}
          ref={content}
          aria-describedby={undefined}
          onEscapeKeyDown={keys.onEscape}
          onKeyDown={keys.onKeyDown}
          onCloseAutoFocus={(event) => {
            // After Add to composer, the caret goes to the composer, not back to the thumbnail.
            if (!sentTo.current) return;
            event.preventDefault();
            sentTo.current.focus();
          }}
          className="fixed inset-0 z-50 flex flex-col outline-none md:flex-row"
        >
          <DialogPrimitive.Title className="sr-only">Annotate {name}</DialogPrimitive.Title>
          <div className="relative flex min-h-0 flex-1 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] md:p-6">
            <StageArea loaded={loaded} alt={request.alt} editor={editor} shapes={shown} />
          </div>
          <aside className="flex max-h-[48dvh] shrink-0 flex-col border-t border-border bg-background text-foreground md:max-h-none md:w-[22rem] md:border-t-0 md:border-l">
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 md:p-4">
              <Toolbar editor={editor} />
              {editor.selected?.kind === "text" ? (
                <TextField editor={editor} shape={editor.selected} onTyping={setTyping} />
              ) : null}
              <Comments editor={editor} />
              <Field label="Prompt">
                <Textarea
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  placeholder="What should the agent do?"
                  rows={3}
                  className="min-h-16 resize-none"
                />
              </Field>
            </div>
            <footer className="flex flex-col gap-2 border-t border-border p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:p-4">
              <TargetLine target={target} />
              {keys.confirming ? (
                <p role="alert" className="m-0 text-xs text-muted-foreground">
                  Press Esc again or Cancel to discard your annotations.
                </p>
              ) : null}
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  className="min-h-11 flex-1 md:min-h-9"
                  onClick={closeAnnotator}
                >
                  Cancel
                </Button>
                <Button
                  className="min-h-11 flex-1 md:min-h-9"
                  disabled={loaded.state !== "ready" || !target.composer || sending}
                  onClick={() => void send()}
                >
                  {sending ? "Adding…" : "Add to composer"}
                </Button>
              </div>
            </footer>
          </aside>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function StageArea({
  loaded,
  alt,
  editor,
  shapes,
}: {
  loaded: Loaded;
  alt: string;
  editor: Editor;
  shapes: readonly Shape[];
}) {
  if (loaded.state === "failed") {
    return (
      <div
        role="alert"
        className="m-auto flex max-w-sm flex-col items-center gap-3 text-center text-sm text-white"
      >
        <Icon name="AlertCircle" className="size-6" aria-hidden />
        <p className="m-0">{loaded.message}</p>
      </div>
    );
  }
  if (loaded.state === "loading") {
    return (
      <output
        aria-label="Loading image"
        className="m-auto block aspect-[4/3] w-full max-w-xl animate-pulse rounded-md bg-muted/20"
      />
    );
  }
  return (
    <Stage
      url={loaded.url}
      image={loaded.image}
      alt={alt}
      shapes={shapes}
      selectedId={editor.selected?.id ?? null}
      tool={editor.tool}
      color={editor.color}
      onIntent={editor.onIntent}
    />
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
      {label}
      {children}
    </label>
  );
}

/**
 * A textarea that edits freely and commits once, on blur, so one edit is one
 * undo step. Key it by the committed value: an undo then starts it afresh.
 */
function CommitTextarea({
  shapeId,
  value,
  placeholder,
  label,
  focusOnMount,
  onFocus,
  onDraft,
  onCommit,
}: {
  shapeId: string;
  value: string;
  placeholder?: string;
  label?: string;
  /** Focus and select the text when the field appears, as it does for a shape just placed. */
  focusOnMount?: boolean;
  onFocus?: () => void;
  onDraft?: (value: string) => void;
  onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <Textarea
      data-shape-field={shapeId}
      aria-label={label}
      value={draft}
      rows={2}
      placeholder={placeholder}
      ref={(node) => {
        if (!focusOnMount || !node || node.ownerDocument.activeElement === node) return;
        node.focus();
        node.select();
      }}
      className="min-h-11 resize-none text-sm"
      onFocus={onFocus}
      onChange={(event) => {
        setDraft(event.target.value);
        onDraft?.(event.target.value);
      }}
      onBlur={() => {
        if (draft !== value) onCommit(draft);
      }}
    />
  );
}

function TextField({
  editor,
  shape,
  onTyping,
}: {
  editor: Editor;
  shape: Extract<Shape, { kind: "text" }>;
  onTyping: (typing: { id: string; text: string } | null) => void;
}) {
  return (
    <Field label="Text">
      <CommitTextarea
        key={`${shape.id}:${shape.text}`}
        shapeId={shape.id}
        value={shape.text}
        focusOnMount={editor.fresh === shape.id}
        onFocus={() => editor.setFresh(null)}
        onDraft={(text) => onTyping({ id: shape.id, text })}
        onCommit={(text) => {
          onTyping(null);
          if (text.trim()) editor.dispatch({ type: "update", shape: { ...shape, text } });
          else editor.remove(shape.id);
        }}
      />
    </Field>
  );
}

function Comments({ editor }: { editor: Editor }) {
  const { shapes, selected, select, dispatch, remove, fresh, setFresh } = editor;
  const pins = pinsOf(shapes);
  return (
    <section aria-label="Comments" className="flex flex-col gap-1.5">
      <h3 className="m-0 text-xs font-medium text-muted-foreground">Comments</h3>
      {pins.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">
          Pick the comment tool and tap the image to pin a numbered comment.
        </p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-2 p-0">
          {pins.map((pin) => (
            <PinRow
              key={pin.id}
              pin={pin}
              number={pinNumber(shapes, pin.id)}
              selected={pin.id === selected?.id}
              fresh={pin.id === fresh}
              onFocus={() => {
                select(pin.id);
                setFresh(null);
              }}
              dispatch={dispatch}
              onRemove={remove}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

function PinRow({
  pin,
  number,
  selected,
  fresh,
  onFocus,
  dispatch,
  onRemove,
}: {
  pin: Extract<Shape, { kind: "pin" }>;
  number: number;
  selected: boolean;
  fresh: boolean;
  onFocus: () => void;
  dispatch: Dispatch<HistoryAction>;
  onRemove: (id: string) => void;
}) {
  return (
    <li className={cn("flex items-start gap-2 rounded-md p-1", selected && "bg-muted")}>
      <span
        aria-hidden
        className="mt-2.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white"
        style={{ background: `var(${COLOR_VARIABLE[pin.color]})` }}
      >
        {number}
      </span>
      <div className="min-w-0 flex-1">
        <CommitTextarea
          key={`${pin.id}:${pin.comment}`}
          shapeId={pin.id}
          label={`Comment ${number}`}
          value={pin.comment}
          placeholder="Comment"
          focusOnMount={fresh}
          onFocus={onFocus}
          onCommit={(comment) => dispatch({ type: "update", shape: { ...pin, comment } })}
        />
      </div>
      <Button
        variant="ghost"
        size="icon"
        className="size-11 shrink-0 md:size-9"
        aria-label={`Delete comment ${number}`}
        onClick={() => onRemove(pin.id)}
      >
        <Icon name="Trash2" aria-hidden />
      </Button>
    </li>
  );
}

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

function Toolbar({ editor }: { editor: Editor }) {
  const { tool, setTool, history, dispatch, selected, remove } = editor;
  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex flex-col gap-2">
        <div
          role="toolbar"
          aria-label="Annotation tools"
          className="flex flex-wrap items-center gap-1"
        >
          {TOOLS.map((entry) => (
            <ToolButton
              key={entry.id}
              label={entry.label}
              hint={entry.key}
              pressed={tool === entry.id}
              onClick={() => setTool(entry.id)}
            >
              {entry.glyph}
            </ToolButton>
          ))}
          <span aria-hidden className="mx-1 h-6 w-px bg-border" />
          <ToolButton
            label="Undo"
            hint="⌘Z"
            disabled={history.past.length === 0}
            onClick={() => dispatch({ type: "undo" })}
          >
            <Icon name="ArrowTurnBackward" aria-hidden />
          </ToolButton>
          <ToolButton
            label="Redo"
            hint="⇧⌘Z"
            disabled={history.future.length === 0}
            onClick={() => dispatch({ type: "redo" })}
          >
            <Icon name="ArrowTurnForward" aria-hidden />
          </ToolButton>
          <ToolButton
            label="Delete selected"
            hint="⌫"
            disabled={!selected}
            onClick={() => selected && remove(selected.id)}
          >
            <Icon name="Trash2" aria-hidden />
          </ToolButton>
        </div>
        <Swatches color={editor.color} onColor={editor.recolor} />
      </div>
    </TooltipProvider>
  );
}

/** An icon button with its name and shortcut in a tooltip; 44px on touch, 36px with a mouse. */
function ToolButton({
  label,
  hint,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  hint: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={pressed ? "secondary" : "ghost"}
          size="icon"
          className="size-11 md:size-9"
          aria-label={label}
          aria-pressed={pressed}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {label} <span className="opacity-70">{hint}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** The colour for new marks, which also recolours the selected one. */
function Swatches({ color, onColor }: { color: ColorId; onColor: (color: ColorId) => void }) {
  return (
    <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
      <legend className="sr-only">Colour</legend>
      {COLORS.map((id) => (
        <label
          key={id}
          className="group relative flex size-11 cursor-pointer items-center justify-center rounded-full md:size-8"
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
            className="size-6 rounded-full border border-border peer-checked:ring-2 peer-checked:ring-ring peer-checked:ring-offset-2 peer-checked:ring-offset-background peer-focus-visible:outline-2 peer-focus-visible:outline-ring md:size-5"
            style={{ background: `var(${COLOR_VARIABLE[id]})` }}
          />
        </label>
      ))}
    </fieldset>
  );
}

function TargetLine({ target }: { target: Target }) {
  if (!target.composer) {
    return <p className="m-0 text-xs text-muted-foreground">Open the thread to send this image.</p>;
  }
  if (target.composers.length === 1) {
    return (
      <p className="m-0 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <span className="shrink-0">To</span>
        <span className="truncate font-medium text-foreground">
          <ThreadTitle threadId={target.composer.scope.threadId} />
        </span>
      </p>
    );
  }
  return (
    <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
      <legend className="mb-1 text-xs text-muted-foreground">Send to</legend>
      {target.composers.map((composer) => (
        <label
          key={composer.key}
          className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 text-sm has-[:checked]:bg-muted md:min-h-8"
        >
          <input
            type="radio"
            name="annotation-target"
            checked={composer === target.composer}
            onChange={() => target.choose(composer.scope.threadId)}
            className="accent-primary"
          />
          <span className="truncate">
            <ThreadTitle threadId={composer.scope.threadId} />
          </span>
        </label>
      ))}
    </fieldset>
  );
}
