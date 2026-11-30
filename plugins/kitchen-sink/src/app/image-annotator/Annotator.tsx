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
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Button } from "@bb-plugins/ui/button";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import { Spinner } from "@bb-plugins/ui/spinner";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { clampShape } from "./model.ts";
import { imageName } from "./prompt.ts";
import {
  annotateRequest,
  closeAnnotator,
  setAnnotateTarget,
  subscribeAnnotateRequest,
  type AnnotateRequest,
} from "./request.ts";
import { canvasMeasure } from "./raster.ts";
import { sendAnnotation } from "./send.ts";
import { AnnotatorSidebar } from "./sidebar.tsx";
import { handleEditorBack, TextBox } from "./TextBox.tsx";
import { Toolbar } from "./toolbar.tsx";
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
            <AnnotatorSidebar
              editor={editor}
              prompt={prompt}
              onPromptChange={setPrompt}
              edit={textBox.edit}
            />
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
  const loading = (
    <output className="m-auto flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
      <Spinner />
      Loading image…
    </output>
  );
  if (loaded.state === "loading") return loading;
  return (
    <Suspense fallback={loading}>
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
    </Suspense>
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
