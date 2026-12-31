// The escape hatch for UIs the component catalog cannot express (games,
// simulations, custom visuals): the model writes a complete self-contained
// HTML document in an ```app fence and it runs in a sandboxed iframe with an
// opaque origin and no network, styled by BB's theme passed in as CSS
// variables. While the fence streams, a second frame draws the markup written
// so far without running any of it. The documents and their bootstrap are in
// appDocument.ts; what a frame may post back is checked in appBridge.ts.
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { toast } from "sonner";
import {
  experimental_saveFile,
  experimental_WideBlock as WideBlock,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { appLibraries } from "../../core/app-block/appLibraries";
import type { ModelState } from "../../core/reply/modelState";
import { SelectionStatus } from "../block/SelectionStatus";
import { AppLibraries } from "./AppLibraries";
import { processPartialHtml } from "../../core/app-block/partialHtml";
import {
  blockedNote,
  parseAppMessage,
  readAppStorage,
  saveAppStorage,
  type AppMessage,
  type AppStorageItems,
} from "./appBridge";
import {
  APP_SANDBOX,
  appFileName,
  buildPreviewSrcdoc,
  buildSrcdoc,
  PREVIEW_SANDBOX,
  resolveTheme,
  themeCss,
  type AppTheme,
} from "../../core/app-block/appDocument";
import { Frame, useBlockAnswerTarget, type AnswerTarget } from "../block/LiveUi";
import { useHeldPlace } from "../block/heldPlace";
import { usePaneBounds } from "../block/paneBounds";
import { loadingHeight, rememberHeight, storedHeight } from "../block/reservedHeight";
import { AnswersContext, useAnswers } from "../block/runtime";
import { AppShareButton } from "../block/share";
import { IconButton } from "../components/kit/iconButton";
import { InMessageLine, SentLine } from "../components/inputs/inputs";
import { useAnimationsOff } from "../components/kit/motion";

const CARD = "border-0 bg-transparent p-0";
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 1400;
/** How often the streaming preview redraws; the first markup goes at once. */
const PREVIEW_POST_MS = 300;
/** An app answers one question: its own. */
const QUESTION = "app";
const EMPTY_SELECTION: ModelState = {};
/** The app's one question is the block's first; module-level so the answer hook's `stage` keeps its identity. */
const placeApp = () => 0;

const clampHeight = (height: number) =>
  Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)));

function readHostTheme(): AppTheme {
  const style = getComputedStyle(document.documentElement);
  return resolveTheme((property) => style.getPropertyValue(property));
}

/**
 * Keeps a frame's theme and motion in step with BB's: a theme switch or the
 * Animations setting reaches the running app without reloading it. The
 * returned `sync` re-sends both once the frame's document has loaded, for a
 * change made while it was loading.
 */
function useHostSync(iframe: RefObject<HTMLIFrameElement | null>, motionOff: boolean): () => void {
  const sentCss = useRef("");
  const postTheme = (force: boolean) => {
    const css = themeCss(readHostTheme());
    if (!force && css === sentCss.current) return;
    sentCss.current = css;
    iframe.current?.contentWindow?.postMessage({ source: "genui-host", type: "theme", css }, "*");
  };
  const sendTheme = useEffectEvent(() => postTheme(false));

  useEffect(() => {
    const onThemeChange = () => sendTheme();
    const observer = new MutationObserver((records) => {
      const themeAttribute = records.some(
        ({ attributeName }) =>
          attributeName === "class" ||
          attributeName === "style" ||
          attributeName?.startsWith("data-"),
      );
      if (themeAttribute) onThemeChange();
    });
    observer.observe(document.documentElement, { attributes: true });
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    scheme.addEventListener("change", onThemeChange);
    return () => {
      observer.disconnect();
      scheme.removeEventListener("change", onThemeChange);
    };
  }, []);

  useEffect(() => {
    iframe.current?.contentWindow?.postMessage(
      { source: "genui-host", type: "motion", off: motionOff },
      "*",
    );
  }, [iframe, motionOff]);

  return () => {
    postTheme(true);
    iframe.current?.contentWindow?.postMessage(
      { source: "genui-host", type: "motion", off: motionOff },
      "*",
    );
  };
}

// Install the listener before srcdoc runs. An effect event sees only the
// latest committed props, even if React interrupts a render while streaming.
function useFrameMessages(
  iframe: RefObject<HTMLIFrameElement | null>,
  receive: (message: AppMessage, frame: HTMLIFrameElement) => void,
) {
  const handle = useEffectEvent(receive);
  useLayoutEffect(() => {
    function onMessage(event: MessageEvent) {
      const frame = iframe.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      const message = parseAppMessage(event.data);
      if (message !== null) handle(message, frame);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [iframe]);
}

export function AppBlock({
  html,
  ready,
  stateKey,
  answers,
  superseded = false,
}: {
  html: string;
  /** The fence is closed: the app runs. Until then the preview draws its markup. */
  ready: boolean;
  /** The block's persistent key: its height, saved storage and answer are kept under it. */
  stateKey: string;
  /** Where `genui.answer` goes; in the gallery nothing persists. */
  answers: AnswerTarget;
  /** A later user message exists in the thread. */
  superseded?: boolean;
}) {
  const [previewed, setPreviewed] = useState(false);
  // The document whose frame has loaded, not a flag: a fence that reopens with
  // more markup (the overlay path) mounts a new document, which starts unloaded.
  const [loadedHtml, setLoadedHtml] = useState<string | null>(null);
  const loaded = loadedHtml === html;
  const onPreviewContent = useCallback(() => setPreviewed(true), []);
  const onAppLoaded = useCallback(() => setLoadedHtml(html), [html]);
  // The preview stays over the finished app until its document loads, so the
  // reader never sees an empty frame between the two.
  const libraries = ready ? appLibraries(html) : null;
  const previewing = !ready || (previewed && !loaded && libraries?.ok === true);
  const renderApp = (scripts: readonly string[]) => (
    <AppFrame
      key={html}
      html={html}
      scripts={scripts}
      stateKey={stateKey}
      target={answers}
      superseded={superseded}
      covered={previewing}
      onLoaded={onAppLoaded}
    />
  );
  // An app has no natural width: in an assistant message it takes the room
  // bb gives wide tables, as inline-vis frames do; elsewhere it fills its column.
  return (
    <WideBlock fit="fill">
      <Frame source={html} language="html" diagnostics={[]}>
        <div className="relative">
          {libraries === null ? null : !libraries.ok ? (
            <p role="alert" className="text-sm text-destructive">
              {libraries.error}
            </p>
          ) : libraries.names.length === 0 ? (
            renderApp([])
          ) : (
            <AppLibraries
              names={libraries.names}
              height={clampHeight(loadingHeight(stateKey, "app"))}
              onError={onAppLoaded}
            >
              {renderApp}
            </AppLibraries>
          )}
          {previewing ? (
            <PreviewFrame
              key="preview"
              html={html}
              stateKey={stateKey}
              cover={ready}
              onContent={onPreviewContent}
            />
          ) : null}
        </div>
      </Frame>
    </WideBlock>
  );
}

/**
 * The markup streamed so far, drawn by a frame that never runs the model's
 * code (appDocument.ts). It keeps "Building app…" until something shows,
 * and remembers its height so the finished app opens at it.
 */
function PreviewFrame({
  html,
  stateKey,
  cover,
  onContent,
}: {
  html: string;
  stateKey: string;
  /** The app is ready and loading under the preview. */
  cover: boolean;
  onContent: () => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const motionOff = useAnimationsOff();
  const [srcdoc] = useState(() => buildPreviewSrcdoc({ theme: readHostTheme(), motionOff }));
  const sync = useHostSync(iframeRef, motionOff);
  const [height, setHeight] = useState(0);
  const latest = useRef(html);
  const posting = useRef<{
    loaded: boolean;
    postedAt: number;
    timer: number | undefined;
    sent: string;
  }>({
    loaded: false,
    postedAt: 0,
    timer: undefined,
    sent: "",
  });

  // Processing happens here, at most once per PREVIEW_POST_MS, not on every streamed token.
  const post = useCallback(() => {
    const state = posting.current;
    clearTimeout(state.timer);
    state.timer = undefined;
    state.postedAt = performance.now();
    const { css, body } = processPartialHtml(latest.current);
    const sent = `${css}\u0000${body}`;
    if (sent === state.sent) return;
    state.sent = sent;
    iframeRef.current?.contentWindow?.postMessage(
      { source: "genui-host", type: "preview", css, body },
      "*",
    );
  }, []);

  useEffect(() => {
    latest.current = html;
    const state = posting.current;
    if (!state.loaded) return;
    // Covering the app: draw the whole document now, so the hand-over matches.
    if (cover) {
      post();
      return;
    }
    if (state.timer !== undefined) return;
    const wait = state.postedAt + PREVIEW_POST_MS - performance.now();
    if (wait <= 0) post();
    else state.timer = window.setTimeout(post, wait);
  }, [html, cover, post]);
  useEffect(() => () => clearTimeout(posting.current.timer), []);

  useFrameMessages(iframeRef, (message, frame) => {
    if (message.type !== "height") return;
    const next = Math.min(MAX_HEIGHT, Math.ceil(message.height));
    setHeight(next);
    if (next === 0) return;
    onContent();
    // Once the app runs under it, the app's own height is the one to keep.
    if (!cover) rememberHeight(stateKey, frame.getBoundingClientRect().width, clampHeight(next));
  });

  return (
    <div
      aria-hidden={cover || undefined}
      className={cn(CARD, cover && "pointer-events-none absolute inset-0 z-10 overflow-hidden")}
    >
      <iframe
        ref={iframeRef}
        title="App preview"
        sandbox={PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
        tabIndex={-1}
        aria-hidden
        onLoad={() => {
          posting.current.loaded = true;
          sync();
          post();
        }}
        className="pointer-events-none block w-full border-0"
        style={{ height }}
      />
      {cover ? null : height > 0 ? (
        <output className="sr-only">Building app…</output>
      ) : (
        <output className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          Building app…
        </output>
      )}
    </div>
  );
}

function AppFrame({
  html,
  scripts,
  stateKey,
  target,
  superseded,
  covered,
  onLoaded,
}: {
  html: string;
  scripts: readonly string[];
  stateKey: string;
  target: AnswerTarget;
  superseded: boolean;
  /** The preview still covers it: hidden until its document loads. */
  covered: boolean;
  onLoaded: () => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const navigate = useBbNavigate();
  const motionOff = useAnimationsOff();
  const sync = useHostSync(iframeRef, motionOff);
  const answers = useBlockAnswerTarget(target, stateKey, superseded, placeApp);
  // Only a thread's apps keep their storage; the gallery's start fresh.
  const persist = target.kind === "thread";
  const [restored] = useState<AppStorageItems>(() => (persist ? readAppStorage(stateKey) : {}));
  /** The app's localStorage as it last posted it, for the download. */
  const storage = useRef(restored);
  const [srcdoc] = useState(() =>
    buildSrcdoc(html, { scripts, theme: readHostTheme(), motionOff, storage: restored }),
  );
  const [height, setHeight] = useState(() => clampHeight(storedHeight(stateKey) ?? MIN_HEIGHT));
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<ModelState | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const bounds = usePaneBounds(dialogRef, full);
  const { place, hold } = useHeldPlace(full);

  // Remembered at this width (a remount, a reload): open at it.
  useLayoutEffect(() => {
    const width = iframeRef.current?.getBoundingClientRect().width ?? 0;
    const atWidth = storedHeight(stateKey, width);
    if (atWidth !== null) setHeight(clampHeight(atWidth));
  }, [stateKey]);

  // Full screen moves the app into the top layer as a modal dialog: the
  // iframe stays where it is in the DOM (moving it would reload the app),
  // and the top layer escapes any transformed or clipping ancestor. With
  // threads side by side it covers the app's own pane; the backdrop dims the rest.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null || typeof dialog.showModal !== "function") return;
    if (full && !dialog.open) dialog.showModal();
    else if (!full && dialog.open) dialog.close();
  }, [full]);

  // The heights it posted in full screen were ignored, and it posts no height twice: ask once it
  // is laid out in the reply again, two frames on.
  useEffect(() => {
    const frame = iframeRef.current;
    if (!full || frame === null) return;
    return () => {
      const ask = () =>
        frame.contentWindow?.postMessage({ source: "genui-host", type: "measure" }, "*");
      requestAnimationFrame(() => requestAnimationFrame(ask));
    };
  }, [full]);

  useFrameMessages(iframeRef, (message, frame) => {
    switch (message.type) {
      case "height": {
        // Full screen lays the app out at its pane's or the window's width: not its height in the reply.
        if (full) return;
        const next = clampHeight(message.height);
        setHeight(next);
        rememberHeight(stateKey, frame.getBoundingClientRect().width, next);
        return;
      }
      case "error":
        setError(message.message);
        return;
      case "storage":
        storage.current = message.items;
        if (persist) saveAppStorage(stateKey, message.items);
        return;
      case "blocked":
        setNote(blockedNote(message.call));
        return;
      case "selection":
        if (
          persist &&
          document.activeElement === frame &&
          navigator.userActivation?.isActive !== false
        ) {
          setSelection(message.values);
        }
        return;
      case "answer":
        void answers.stage(
          QUESTION,
          message.text === null ? null : { text: message.text, selection: true },
        );
        return;
      case "openLink":
        // Always the browser, never Review: the app's own script chose this link, not BB.
        if (!navigate.openUrl(message.url)) toast.error(`Couldn't open ${message.url}`);
        return;
      case "escape":
        setFull(false);
        return;
    }
  });

  const download = async () => {
    const file = buildSrcdoc(html, {
      scripts,
      theme: readHostTheme(),
      motionOff: false,
      storage: storage.current,
      standalone: true,
    });
    await experimental_saveFile({
      fileName: appFileName(html),
      blob: new Blob([file], { type: "text/html" }),
    });
  };

  return (
    <AnswersContext value={answers}>
      <div ref={place}>
        <dialog
          ref={dialogRef}
          aria-label="App"
          // Closed by Escape with focus outside the app (inside it, the app posts "escape").
          onClose={() => setFull(false)}
          className={cn(
            "group/app relative m-0 block h-auto w-full max-h-none max-w-none text-foreground",
            // Full screen on a phone, the padding clears the status bar, the rounded corners and the home indicator.
            full
              ? "fixed inset-0 flex size-full flex-col rounded-none border-0 bg-background pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] pt-[max(1rem,env(safe-area-inset-top))] backdrop:bg-black/40"
              : CARD,
          )}
          style={full && bounds !== null ? { ...bounds, right: "auto", bottom: "auto" } : undefined}
        >
          <iframe
            ref={iframeRef}
            title="App"
            sandbox={APP_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={srcdoc}
            onLoad={() => {
              // A theme or motion change during loading reached the previous document: re-sync.
              sync();
              onLoaded();
            }}
            className={cn(
              "block w-full border-0",
              full && "min-h-0 flex-1",
              covered && "invisible",
            )}
            style={full ? undefined : { height }}
          />
          <AppStatus
            target={target}
            stateKey={stateKey}
            selection={selection}
            sharesSelection={html.includes("setModelState")}
            error={error}
            note={note}
          />
          <AppToolbar
            html={html}
            target={target}
            full={full}
            download={download}
            onToggle={() => {
              if (!full) hold();
              setFull(!full);
            }}
          />
        </dialog>
      </div>
    </AnswersContext>
  );
}

function AppStatus({
  target,
  stateKey,
  selection,
  sharesSelection,
  error,
  note,
}: {
  target: AnswerTarget;
  stateKey: string;
  selection: ModelState | null;
  sharesSelection: boolean;
  error: string | null;
  note: string | null;
}) {
  const answers = useAnswers();
  const staged = answers.staged.has(QUESTION);
  let sent: string | null = null;
  for (const entry of answers.sent ?? []) {
    if (entry.question === QUESTION) sent = entry.text;
  }
  return (
    <>
      {error === null ? null : (
        <p className="mt-2 text-xs text-destructive [overflow-wrap:anywhere]">{error}</p>
      )}
      {note === null ? null : (
        <output className="mt-2 block text-xs text-muted-foreground">{note}</output>
      )}
      {target.kind === "thread" && (selection !== null || sharesSelection) ? (
        <SelectionStatus
          threadId={target.threadId}
          block={stateKey}
          values={selection ?? EMPTY_SELECTION}
          edited={selection !== null}
        />
      ) : null}
      {staged || sent !== null ? (
        <div className="mt-2">{staged ? <InMessageLine /> : <SentLine text={sent} />}</div>
      ) : null}
    </>
  );
}

function AppToolbar({
  html,
  target,
  full,
  download,
  onToggle,
}: {
  html: string;
  target: AnswerTarget;
  full: boolean;
  download: () => Promise<void>;
  onToggle: () => void;
}) {
  return (
    <div
      className={cn(
        "z-10 flex items-center gap-1 rounded-lg border border-border bg-background/90 p-1 shadow-sm transition-opacity duration-150",
        // Give adjacent buttons real hit areas. On small and touch screens
        // keep the toolbar in its own row so it can't cover app controls.
        "max-md:[&_button]:size-11 pointer-coarse:[&_button]:size-11",
        full
          ? "order-first mb-2 self-end"
          : "ml-auto w-fit max-md:mt-1 pointer-coarse:mt-1 md:pointer-fine:absolute md:pointer-fine:right-2 md:pointer-fine:top-2 md:pointer-fine:opacity-0 focus-within:opacity-100 group-hover/app:opacity-100 [@media(hover:none)]:opacity-100",
      )}
    >
      {/* Full screen, the dialog is in the top layer, above the tooltips' portal, so a native title carries each hint there. */}
      <AppShareButton html={html} target={target} full={full} />
      <span className="inline-flex" title={full ? "Download as HTML" : undefined}>
        <IconButton label="Download as HTML" onClick={download}>
          <Icon name="Download" aria-hidden />
        </IconButton>
      </span>
      <span className="inline-flex" title={full ? "Close full screen (Esc)" : undefined}>
        <IconButton
          label={full ? "Close full screen" : "Full screen"}
          tooltip={full ? "Close full screen (Esc)" : "Full screen"}
          onClick={onToggle}
        >
          <Icon name={full ? "X" : "Maximize2"} aria-hidden />
        </IconButton>
      </span>
    </div>
  );
}
