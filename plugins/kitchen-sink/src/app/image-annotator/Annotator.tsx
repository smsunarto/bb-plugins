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
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";
import { Button } from "@bb-plugins/ui/button";
import { DialogOverlay } from "@bb-plugins/ui/dialog";
import { useMediaQuery } from "@bb-plugins/ui/hooks/use-media-query";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { cn } from "@bb-plugins/ui/utils";
import { clampShape, type Size } from "./model.ts";
import { imageName } from "./prompt.ts";
import {
  annotateRequest,
  closeAnnotator,
  setAnnotateTarget,
  subscribeAnnotateRequest,
  type AnnotateRequest,
} from "./request.ts";
import { canvasMeasure } from "./raster.ts";
import { sendAnnotation, type Sent } from "./send.ts";
import { AnnotatorSidebar, PromptField, promptEdit } from "./sidebar.tsx";
import { handleEditorBack, TextBox } from "./TextBox.tsx";
import { Toolbar } from "./toolbar.tsx";
import { holdHeight, setHidden } from "./style.ts";
import { arrive, depart, prefersReducedMotion, type Rect } from "./travel.ts";
import {
  useEditor,
  useEditorKeys,
  useImage,
  useTextBox,
  type DiscardBy,
  type Editor,
  type Loaded,
} from "./use-editor.ts";

/**
 * The canvas editor, with Konva, loads on the first open rather than with bb:
 * the editor starts fetching it while the image loads.
 */
const loadStage = () => import("./Stage.tsx");
const Stage = lazy(loadStage);

/**
 * Room to float the toolbar above the image and the panel beside it. A phone held sideways is
 * wide enough but too short, so it keeps the stacked layout.
 */
const FLOATING_QUERY = "(min-width: 900px) and (min-height: 560px)";
/** A card floating over bb: the surface bb's menus and popovers use. */
const CARD = "rounded-xl border border-border bg-popover text-popover-foreground";
/**
 * The card the image sits on: its border and padding, in CSS pixels, on each side. It sets the
 * image off the dimmed app, however dark the screenshot, as the toolbar and panel cards are. The
 * frames' padding holds its room, so the image keeps the size it fits at.
 */
const MAT = 7;
/** The space held for an image still loading, or one that failed, when its size isn't known. */
const PLACEHOLDER: Size = { width: 480, height: 300 };
/** A small image grows until its long side reaches this, so its marks stay workable. */
const SMALL_IMAGE_SIDE = 360;

/** `size` scaled to fit `area`: never past its own pixels, except a small image grows to `SMALL_IMAGE_SIDE`. */
function fitInto(area: Size, size: Size): Size | null {
  const grow = Math.max(1, SMALL_IMAGE_SIDE / Math.max(size.width, size.height));
  const scale = Math.min(area.width / size.width, area.height / size.height, grow);
  return scale > 0 ? { width: size.width * scale, height: size.height * scale } : null;
}

/**
 * The space the image may take, from the frame's content box, and the size it takes there. The
 * frame changes when the layout does, so it is observed through a callback ref.
 */
function useFit(image: Size | null, expected: Size | undefined) {
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [area, setArea] = useState<Size | null>(null);
  useEffect(() => {
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setArea((current) =>
        current?.width === width && current?.height === height ? current : { width, height },
      );
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);
  // Stable while nothing changed: the stage is memoised, and the prompt re-renders on every key.
  const fit = useMemo(
    () => (area ? fitInto(area, image ?? expected ?? PLACEHOLDER) : null),
    [area, image, expected],
  );
  return { setFrame, area, fit };
}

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
  // The editor's canvas loads alongside the image, so it is ready when the image is.
  useEffect(() => void loadStage(), []);
  const editor = useEditor(loaded.state === "ready" ? loaded.image : null);
  const floating = useMediaQuery(FLOATING_QUERY);
  const { setFrame, area, fit } = useFit(
    loaded.state === "ready" ? loaded.image : null,
    request.size,
  );
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState<AbortController | null>(null);
  const keys = useEditorKeys(editor, prompt);
  const { markSent, onCloseAutoFocus } = useFocusAfterSend();
  /** On a phone, typing happens in a full-screen text box, never over the image and the sheet. */
  const phone = usePointerCoarse();
  const root = useRef<HTMLDivElement>(null);
  const textBox = useTextBox(editor, phone, root);
  const stageBox = useRef<HTMLDivElement>(null);
  const chrome = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  useHeldWhileTyping(textBox.open, root, chrome);
  useArrival({
    from: request.from,
    url: loaded.state === "ready" ? loaded.url : null,
    fit,
    root,
    stageBox,
    chrome,
  });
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
      markSent(target);
      await leaveFor(added, { root, stageBox, chrome, overlay });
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
  /** A phone's stacked editor: one-row toolbar and prompt bar, and no panel labels or mark list. */
  const compact = phone && !floating;
  const actions: Actions = {
    warnedBy: keys.warnedBy,
    target,
    sending: sending !== null,
    canSend: ready && target !== null && sending === null,
    // Like Escape and back, Cancel asks once before it throws work away.
    onCancel: () => keys.onCancel() || closeAnnotator(request.id),
    onSend: () => void send(),
  };
  const layout: LayoutProps = {
    setFrame,
    fit,
    stageBox,
    compact,
    stage: <StageArea loaded={loaded} alt={request.alt} editor={editor} fit={fit} />,
    toolbar: <Toolbar editor={editor} compact={compact} />,
    panel: compact ? (
      <PromptBar actions={actions}>
        <PromptField
          bare
          value={prompt}
          onChange={setPrompt}
          edit={promptEdit(textBox.edit, prompt, setPrompt)}
        />
      </PromptBar>
    ) : (
      <>
        <AnnotatorSidebar
          editor={editor}
          prompt={prompt}
          onPromptChange={setPrompt}
          edit={textBox.edit}
        />
        <PanelFooter actions={actions} />
      </>
    ),
  };
  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => (open ? undefined : closeAnnotator(request.id))}
    >
      <DialogPrimitive.Portal>
        {/* bb stays in view behind the editor, dimmed. */}
        <DialogOverlay ref={overlay} className="bg-black/80" />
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
          onCloseAutoFocus={onCloseAutoFocus}
          ref={root}
          // bb sets --bb-shell-height to the space above a phone keyboard, which the text box fills.
          className="fixed inset-x-0 top-0 z-50 h-[var(--bb-shell-height,100dvh)] text-foreground outline-none"
        >
          <DialogPrimitive.Title className="sr-only">Annotate {name}</DialogPrimitive.Title>
          {/* Says which mark an edit added or removed, whatever made it: the canvas is not read. */}
          <output aria-live="polite" className="sr-only">
            {editor.announcement}
          </output>
          {/* The text box covers the editor; nothing behind it takes focus or clicks. */}
          <div
            ref={chrome}
            inert={textBox.open || undefined}
            // No taps during the text box's guard or while the image leaves for the composer.
            className={cn("size-full", (textBox.shielded || sending) && "pointer-events-none")}
          >
            {floating ? (
              <FloatingLayout {...layout} area={area} />
            ) : (
              <StackedLayout {...layout} area={area} />
            )}
          </div>
          {textBox.request ? <TextBox request={textBox.request} onClose={textBox.close} /> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

interface LayoutProps {
  setFrame: (frame: HTMLDivElement | null) => void;
  fit: Size | null;
  /** The image's own box, where the travel lands and leaves from. */
  stageBox: RefObject<HTMLDivElement | null>;
  /** A phone's one-row bars, both as wide as the screen allows, so swapping their rows moves nothing. */
  compact: boolean;
  stage: ReactNode;
  toolbar: ReactNode;
  panel: ReactNode;
}

/** The image's place: an edge once it shows; while it loads or failed, `stage` fills it. */
function ImageBox({
  fit,
  stageBox,
  stage,
  above,
  children,
}: Omit<LayoutProps, "setFrame" | "toolbar" | "panel" | "compact"> & {
  /** Placed before the image, so Tab meets it first, as the eye does. */
  above?: ReactNode;
  children?: ReactNode;
}) {
  if (!fit) return null;
  return (
    <div
      className={cn(CARD, "relative shrink-0 p-1.5")}
      style={{ width: fit.width + 2 * MAT, height: fit.height + 2 * MAT }}
    >
      {above}
      <div ref={stageBox} className="size-full overflow-hidden rounded-sm">
        {stage}
      </div>
      {children}
    </div>
  );
}

/**
 * The toolbar floats above the image and the panel beside it. The frame's padding holds their
 * room, so centring the image in its content box centres the whole group on the screen.
 */
function FloatingLayout({
  setFrame,
  area,
  fit,
  stageBox,
  stage,
  toolbar,
  panel,
}: LayoutProps & { area: Size | null }) {
  // The panel starts at the image card's top and may reach the bottom of the frame's content box
  // and the card's room below it.
  const panelHeight: CSSProperties | undefined =
    area && fit ? { maxHeight: (area.height + fit.height) / 2 + 2 * MAT } : undefined;
  return (
    <div
      ref={setFrame}
      className="flex size-full items-center justify-center pt-[calc(max(2rem,6vh)+3.75rem+7px)] pr-[calc(max(2rem,5vw)+21rem+7px)] pb-[calc(max(2rem,6vh)+7px)] pl-[calc(max(2rem,5vw)+7px)]"
    >
      <ImageBox
        fit={fit}
        stageBox={stageBox}
        stage={stage}
        above={
          <div
            className={cn(CARD, "absolute bottom-full left-1/2 mb-3 w-max -translate-x-1/2 p-1")}
          >
            {toolbar}
          </div>
        }
      >
        <div
          className={cn(CARD, "absolute top-0 left-full ml-4 flex w-80 flex-col overflow-hidden")}
          style={panelHeight}
        >
          {panel}
        </div>
      </ImageBox>
    </div>
  );
}

/**
 * A phone's or narrow window's layout: toolbar, image, then the panel. The toolbar and panel sit in
 * flow, so a wrapped toolbar still leaves the image its room, and are drawn moved in to hug the
 * image card: the dimmed app shows around the group, not between its parts.
 */
function StackedLayout({
  setFrame,
  area,
  fit,
  stageBox,
  compact,
  stage,
  toolbar,
  panel,
}: LayoutProps & { area: Size | null }) {
  const slack = area && fit ? Math.max(0, (area.height - fit.height) / 2) : 0;
  return (
    <div className="flex size-full flex-col gap-2 pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.5rem,env(safe-area-inset-right))] pb-[max(0.5rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))] pl-[max(0.5rem,env(safe-area-inset-left))]">
      <div
        className={cn(
          CARD,
          "max-w-full shrink-0 self-center p-1 pointer-coarse:p-0.5",
          compact && "w-full max-w-md",
        )}
        style={{ transform: `translateY(${slack}px)` }}
      >
        {toolbar}
      </div>
      <div
        ref={setFrame}
        className="flex min-h-16 min-w-0 flex-1 items-center justify-center p-[7px]"
      >
        <ImageBox fit={fit} stageBox={stageBox} stage={stage} />
      </div>
      <div
        className={cn(
          CARD,
          // Not clipped: the phone bar's discard warning floats above it.
          "relative flex max-h-[45%] w-full max-w-md shrink-0 flex-col self-center",
        )}
        style={{ transform: `translateY(${-slack}px)` }}
      >
        {panel}
      </div>
    </div>
  );
}

/** What the panel's buttons show and do. */
interface Actions {
  warnedBy: DiscardBy | null;
  target: ThreadComposer | null;
  sending: boolean;
  canSend: boolean;
  onCancel: () => void;
  onSend: () => void;
}

/** Where the image goes, and the buttons that send or discard it. */
function PanelFooter({ actions }: { actions: Actions }) {
  const { warnedBy, target, sending, canSend, onCancel, onSend } = actions;
  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
      <TargetLine target={target} />
      <div className="flex gap-2">
        <Button
          // Quiet beside Add to composer, the one filled action; red once it would discard.
          variant={warnedBy ? "destructive" : "ghost"}
          className="flex-1 pointer-coarse:h-11"
          onClick={onCancel}
        >
          {warnedBy ? "Discard" : "Cancel"}
        </Button>
        <Button className="flex-1 pointer-coarse:h-11" disabled={!canSend} onClick={onSend}>
          {sending ? <Spinner /> : null}
          {sending ? "Adding…" : "Add to composer"}
        </Button>
      </div>
      {/* Below the buttons, so Cancel stays under the pointer for its second press. */}
      {warnedBy ? <DiscardWarning by={warnedBy} /> : null}
    </div>
  );
}

/**
 * A phone's panel: Cancel, the prompt and Add in one row, as bb's own composer, so the image keeps
 * the screen. Only a discard warning or a missing thread adds a line.
 */
function PromptBar({ actions, children }: { actions: Actions; children: ReactNode }) {
  const { warnedBy, target, sending, canSend, onCancel, onSend } = actions;
  return (
    <div className="flex flex-col gap-2 p-1.5">
      {/* Floats above the bar, so the bar and the image keep their place while it shows. */}
      {warnedBy ? (
        <div className={cn(CARD, "absolute inset-x-0 bottom-full mb-2 px-3 py-2.5")}>
          <DiscardWarning by={warnedBy} />
        </div>
      ) : null}
      {target ? null : (
        <div className="px-1.5 pt-1">
          <TargetLine target={null} />
        </div>
      )}
      <div className="flex items-end gap-1.5">
        <Button
          // Quiet beside Add, the one filled action; red, the same size, once it would discard.
          variant={warnedBy ? "destructive" : "ghost"}
          size="icon"
          className="size-11 shrink-0"
          aria-label={warnedBy ? "Discard" : "Cancel"}
          onClick={onCancel}
        >
          <Icon name={warnedBy ? "Trash2" : "X"} aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">{children}</div>
        <Button
          size="icon"
          className="size-11 shrink-0"
          aria-label={sending ? "Adding to composer" : "Add to composer"}
          disabled={!canSend}
          onClick={onSend}
        >
          {sending ? <Spinner /> : <Icon name="ArrowUp" aria-hidden />}
        </Button>
      </div>
    </div>
  );
}

/**
 * Where the caret goes once the editor closes: after Add to composer, to the composer, not back to
 * the thumbnail. `markSent` records the composer once the image is added.
 */
function useFocusAfterSend() {
  const sentTo = useRef<PluginComposerApi | null>(null);
  const onCloseAutoFocus = useCallback((event: Event) => {
    if (!sentTo.current) return;
    event.preventDefault();
    sentTo.current.focus();
  }, []);
  const markSent = useCallback((composer: PluginComposerApi) => {
    sentTo.current = composer;
  }, []);
  return { markSent, onCloseAutoFocus };
}

/** The marked-up image flies into the composer's new attachment, when the editor is still there. */
async function leaveFor(
  sent: Sent,
  parts: Record<"root" | "stageBox" | "chrome" | "overlay", RefObject<HTMLDivElement | null>>,
): Promise<void> {
  const [host, stage, editor] = [parts.root.current, parts.stageBox.current, parts.chrome.current];
  if (!host || !stage || !editor) return;
  await depart({ ...sent, host, stage, editor, overlay: parts.overlay.current });
}

/**
 * While the phone's text box is open, the editor keeps the height it had: the keyboard then rises
 * over it rather than squeezing it, so the image doesn't shrink and grow back around every edit.
 * Measured before the box takes focus, so before the keyboard rises.
 */
function useHeldWhileTyping(
  open: boolean,
  root: RefObject<HTMLDivElement | null>,
  chrome: RefObject<HTMLDivElement | null>,
): void {
  useLayoutEffect(() => {
    const [host, editor] = [root.current, chrome.current];
    if (!host || !editor) return;
    holdHeight(editor, open ? host.clientHeight : null);
  }, [open, root, chrome]);
}

/** How long the editor waits for its image before it shows without the travel. */
const ARRIVAL_WAIT_MS = 400;

/**
 * Opened by a click on a picture, the editor stays hidden until its image is ready, then the image
 * grows from that picture into place while the editor fades in. An image slower than
 * `ARRIVAL_WAIT_MS`, a shortcut, or a preference for less motion shows the editor at once.
 * Hiding is a style on the editor, not state, so the arrival costs no render.
 */
function useArrival({
  from,
  url,
  fit,
  root,
  stageBox,
  chrome,
}: {
  from: Rect | undefined;
  url: string | null;
  fit: Size | null;
  root: RefObject<HTMLDivElement | null>;
  stageBox: RefObject<HTMLDivElement | null>;
  chrome: RefObject<HTMLDivElement | null>;
}): void {
  const waiting = useRef(from !== undefined && !prefersReducedMotion(window));
  const cancel = useRef<(() => void) | null>(null);
  // Before the first paint, so the editor never shows in place first.
  useLayoutEffect(() => {
    const editor = chrome.current;
    if (!waiting.current || !editor) return;
    setHidden(editor, true);
    const timer = setTimeout(() => {
      waiting.current = false;
      setHidden(editor, false);
    }, ARRIVAL_WAIT_MS);
    return () => {
      clearTimeout(timer);
      setHidden(editor, false);
      cancel.current?.();
    };
  }, [chrome]);
  useLayoutEffect(() => {
    if (!waiting.current || !from || !url || !fit) return;
    const [host, stage, editor] = [root.current, stageBox.current, chrome.current];
    if (!host || !stage || !editor) return;
    waiting.current = false;
    setHidden(editor, false);
    cancel.current = arrive({ host, src: url, from, stage, editor });
  }, [from, url, fit, root, stageBox, chrome]);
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

/**
 * Names the key that raised it: Escape never leaves the page, but back does once the editor
 * holds no history entry, so a warning Escape raised must not send the user to back.
 */
function DiscardWarning({ by }: { by: DiscardBy }) {
  return (
    <p role="alert" className="m-0 text-sm text-destructive">
      {by === "back"
        ? "Go back again or tap Discard to lose your annotations."
        : by === "escape"
          ? "Press Esc again or Discard to lose your annotations."
          : "Your annotations haven't been added. Discard them?"}
    </p>
  );
}

function StageArea({
  loaded,
  alt,
  editor,
  fit,
}: {
  loaded: Loaded;
  alt: string;
  editor: Editor;
  fit: Size | null;
}) {
  if (loaded.state === "failed") {
    return (
      <div
        role="alert"
        className="flex size-full flex-col items-center justify-center gap-3 p-6 text-center text-sm"
      >
        <Icon name="AlertCircle" className="size-6 text-muted-foreground" aria-hidden />
        <p className="m-0 max-w-sm">{loaded.message}</p>
      </div>
    );
  }
  const loading = (
    <output className="block size-full">
      <Skeleton className="size-full" />
      <span className="sr-only">Loading image…</span>
    </output>
  );
  if (loaded.state === "loading" || !fit) return loading;
  return (
    <Suspense fallback={loading}>
      <Stage
        url={loaded.url}
        image={loaded.image}
        fit={fit}
        alt={alt}
        shapes={editor.shapes}
        selectedId={editor.selected?.id ?? null}
        tool={editor.tool}
        color={editor.color}
        onIntent={editor.onIntent}
      />
    </Suspense>
  );
}

function TargetLine({ target }: { target: ThreadComposer | null }) {
  return (
    <p className="m-0 flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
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
