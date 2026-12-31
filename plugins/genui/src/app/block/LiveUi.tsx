// Renders a compiled spec and re-evaluates it locally on every state change
// (no model round trip). Shared by fenced ```ui blocks and stored ::ui UIs;
// each caller supplies where answers go and how file links reach its thread.
import { requestPullRequestReview } from "@bb-plugins/review-request";
import {
  useCallback,
  useEffect,
  useId,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import {
  applyWatchers,
  collectLoads,
  dataKey,
  evaluate,
  initialState,
  type LoadedData,
  type Program,
} from "../../core/language";
import { modelSelection } from "../../core/reply/modelState";
import { SelectionStatus } from "./SelectionStatus";
import { answersText } from "../../core/reply/answers";
import type { Action, Diagnostic, UiState, Value } from "../../core/language/types";
import { GALLERY_SHEET, sheetFor, useBlockAnswers, type Selection } from "../reply/answerSheet";
import { copyText } from "./clipboard";
import {
  DiagnosticList,
  exampleTitle,
  GalleryFooter,
  type GalleryExample,
  type SourceFile,
  type SourceLanguage,
} from "./FrameFooter";
import { Alert } from "@bb-plugins/ui/alert";
import { CompactButton } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { RenderNodes } from "./render";
import { useReservedHeight } from "./reservedHeight";
import {
  AnswersContext,
  OpenCallsContext,
  StreamingContext,
  UiRuntimeContext,
  type Answers,
  type UiRuntime,
} from "./runtime";
import { openableLink } from "../components/inputs/action-logic";
import { HintProvider } from "../components/inputs/button";
import {
  EntranceContext,
  newStreamCadence,
  trackStream,
  useMotionScope,
} from "../components/kit/motion";

/** Blocks mounted in this page, so a remount (BB's timeline while scrolling) doesn't replay entrances. */
const MOUNTED = new Set<string>();
const NONE_OPEN: ReadonlySet<string> = new Set();
/** Long enough to cover the remount's first commit, short enough for the user's next action to animate. */
const REMOUNT_QUIET_MS = 300;
/** Where a question that is not on screen sorts within its block. */
const UNPLACED = Number.MAX_SAFE_INTEGER;

function useBlockEntrance(stateKey: string, source: string, streaming: boolean) {
  const [entrance] = useState(() => ({
    quietUntil: MOUNTED.has(stateKey) ? performance.now() + REMOUNT_QUIET_MS : 0,
    stream: newStreamCadence(),
  }));
  const tracked = useRef<{ source: string; streaming: boolean } | null>(null);
  // Count only committed chunks. Newly mounted children read this shared
  // cadence in layout effects, before a parent's layout effect could set it.
  useInsertionEffect(() => {
    MOUNTED.add(stateKey);
    if (tracked.current?.source === source && tracked.current.streaming === streaming) return;
    tracked.current = { source, streaming };
    trackStream(entrance.stream, streaming, performance.now());
  }, [entrance, source, stateKey, streaming]);
  return entrance;
}

/**
 * Where a block's answers go. In a thread they are staged into the thread's
 * composer (app/reply/answerSheet.ts), and `send` posts one at once only when the
 * thread has no composer on screen. The gallery shows what it would stage.
 */
export type AnswerTarget =
  | {
      readonly kind: "thread";
      readonly threadId: string;
      /** The assistant message holding the block. */
      readonly messageId: string;
      /** The block's index among the message's ```ui blocks. */
      readonly fence: number;
      /** The message's index in the thread, once known (reply order of the answers). */
      readonly reply: number | null;
      send(text: string): Promise<void>;
    }
  | { readonly kind: "gallery" };

/** Values the user changed earlier for this UI, from localStorage. */
function readStoredValues(storageKey: string): Record<string, Value> {
  try {
    const raw = localStorage.getItem(storageKey);
    const saved: unknown = raw === null ? null : JSON.parse(raw);
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
    // fromEntries defines own properties, so a `__proto__` state name stays data.
    return Object.fromEntries(Object.entries(saved as Record<string, Value>));
  } catch {
    return {};
  }
}

function withEdits(initial: UiState, edits: UiState): Record<string, Value> {
  return Object.fromEntries(
    Object.entries(initial).map(([name, value]) => [
      name,
      Object.hasOwn(edits, name) ? edits[name] : value,
    ]),
  );
}

/** A restored selection must never look like a fresh edit to the agent. */
function useLocalEdits(stateKey: string) {
  const [restored] = useState(() => readStoredValues(stateKey));
  const [changed, setChanged] = useState(restored);
  const edited = changed !== restored;
  useEffect(() => {
    if (!edited) return;
    try {
      localStorage.setItem(stateKey, JSON.stringify(changed));
    } catch {
      // Storage full or unavailable: the UI keeps working, it just won't persist.
    }
  }, [stateKey, changed, edited]);
  return { changed, setChanged, edited };
}

function isReadingSource(file: SourceFile): boolean {
  return file.status === "reading";
}

export function LiveUi({
  program,
  compileDiagnostics,
  source,
  stateKey,
  data,
  answers: target,
  openFile,
  loadImage,
  readText,
  loadVideo,
  superseded = false,
  threadId,
  blockKey,
  gallery,
  streaming = false,
  open = NONE_OPEN,
}: {
  program: Program;
  compileDiagnostics: readonly Diagnostic[];
  source: string;
  stateKey: string;
  /** Files the spec reads with Load and Snippet, keyed by `dataKey`; a file not in it is still being read. */
  data: ReadonlyMap<string, LoadedData>;
  answers: AnswerTarget;
  openFile: UiRuntime["openFile"];
  loadImage: UiRuntime["loadImage"];
  readText: UiRuntime["readText"];
  loadVideo: UiRuntime["loadVideo"];
  /**
   * A later user message exists in the thread (see UiRuntime.superseded);
   * null while that isn't known yet, when the block remembers no height.
   */
  superseded?: boolean | null;
  threadId: UiRuntime["threadId"];
  blockKey: UiRuntime["blockKey"];
  /** Set on the gallery page: which example this is (see Frame). */
  gallery?: GalleryExample;
  /** The reply is still writing this block: what mounts fades at the stream's pace (motion.ts). */
  streaming?: boolean;
  /** The calls still being written (core/language/streaming.ts). */
  open?: ReadonlySet<string>;
}) {
  // State is the program's initial values overlaid with what the user changed.
  // Keeping the two apart lets a still-streaming program add state variables
  // without resetting the ones the user already moved.
  const initial = useMemo(() => initialState(program, data), [program, data]);
  const { changed, setChanged, edited } = useLocalEdits(stateKey);
  const state = useMemo(() => withEdits(initial, changed), [initial, changed]);

  const navigate = useBbNavigate();
  const setValue = useCallback(
    (name: string, value: Value) => {
      if (!Object.hasOwn(initial, name)) return;
      setChanged((previous) => {
        const prevState = withEdits(initial, previous);
        const nextState = { ...prevState, [name]: value };
        const { state: settled, changed: cascaded } = applyWatchers(
          program,
          prevState,
          nextState,
          data,
        );
        const updated: Record<string, Value> = { ...previous, [name]: value };
        for (const key of cascaded) updated[key] = settled[key];
        return updated;
      });
    },
    [initial, program, data, setChanged],
  );

  // Whether the press that runs an action held a modifier: Buttons run actions on any click, and
  // a modified one keeps a link on GitHub. Each click or key press records its own, and `run`
  // reads it before its first await, so a slow earlier action cannot change the answer.
  const modifiedPress = useRef(false);
  const notePress = useCallback(
    (event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">) => {
      modifiedPress.current = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    },
    [],
  );

  const runAction = useCallback(
    async (action: Action, plain: boolean) => {
      switch (action.type) {
        case "set":
          setValue(action.name, action.value);
          return;
        case "send":
          // An answer: the Button or List row holding it stages it.
          return;
        case "openUrl": {
          // The same check as the hint's, so the hint never names a link this refuses.
          const url = openableLink(action.url);
          if (url === null)
            throw new Error(`Only http and https links can be opened: ${action.url}`);
          // A pull request's own page opens as its Review beside the thread when Source Control
          // takes it; a modified click, or no Source Control, opens GitHub.
          if (
            threadId !== null &&
            plain &&
            requestPullRequestReview({ url: url.href, threadId, navigating: false })
          )
            return;
          if (!navigate.openUrl(url.href)) throw new Error(`Couldn't open ${url.href}`);
          return;
        }
        case "copy":
          if (!(await copyText(() => action.text)))
            throw new Error("Couldn't copy to the clipboard");
          toast.success("Copied");
          return;
      }
    },
    [navigate, setValue, threadId],
  );

  // Keep the last measured height while pictures and code viewers are loading.
  const [holds, setHolds] = useState(0);
  const holdHeight = useCallback(() => {
    setHolds((count) => count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      setHolds((count) => count - 1);
    };
  }, []);

  const runtime = useMemo<UiRuntime>(
    () => ({
      setValue,
      openFile,
      loadImage,
      holdHeight,
      readText,
      loadVideo,
      // The reply being written is the thread's latest, whatever the outline says so far.
      superseded: streaming ? false : superseded,
      threadId,
      blockKey,
      async run(actions, options) {
        const plain = options?.plain ?? !modifiedPress.current;
        modifiedPress.current = false;
        try {
          for (const action of actions) await runAction(action, plain);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
      },
    }),
    [
      setValue,
      openFile,
      loadImage,
      holdHeight,
      readText,
      loadVideo,
      superseded,
      streaming,
      threadId,
      blockKey,
      runAction,
    ],
  );

  const blockRoot = useRef<HTMLDivElement | null>(null);
  // A question's place in the block: document order of the controls on screen.
  const place = useCallback((question: string) => {
    const placed = [
      ...(blockRoot.current?.querySelectorAll("[data-genui-question]") ?? []),
    ].findIndex((element) => element.getAttribute("data-genui-question") === question);
    return placed === -1 ? UNPLACED : placed;
  }, []);
  const answers = useBlockAnswerTarget(target, stateKey, superseded === true, place);

  // Select and render the same evaluated controls. Memoizing the elements
  // lets React skip the tree when only a parent re-renders.
  const { tree, shared, diagnostics } = useMemo(() => {
    const { roots, diagnostics } = evaluate(program, state, data);
    return {
      tree: <RenderNodes nodes={roots} isolate />,
      shared: program.sharesSelection ? modelSelection(roots) : null,
      diagnostics,
    };
  }, [program, state, data]);
  // The gallery reads files from its own folder, so they're listed under gallery/.
  const inGallery = gallery !== undefined;
  const files = useMemo(
    () =>
      collectLoads(program).map((request): SourceFile => {
        const loaded = data.get(dataKey(request));
        return {
          path:
            inGallery && !request.path.startsWith("/") ? `gallery/${request.path}` : request.path,
          kind: request.raw ? "Snippet" : "Load",
          status: loaded === undefined ? "reading" : loaded.ok ? "read" : { error: loaded.error },
        };
      }),
    [program, data, inGallery],
  );
  // A failed sample can be retried. Keep its measured space and never save
  // the shorter error message as the size of the working example.
  const retryData =
    gallery && files.some((file) => typeof file.status === "object")
      ? gallery.retryData
      : undefined;
  const { content, minHeight } = useReservedHeight(
    stateKey,
    holds > 0 || retryData !== undefined || files.some(isReadingSource),
    superseded === null,
    // A gallery example's size after the reader opens something in it is not its own.
    inGallery,
  );
  const entrance = useBlockEntrance(stateKey, source, streaming);

  const preview = answers.target === "gallery" ? answersText([...answers.staged.values()]) : null;
  return (
    <UiRuntimeContext value={runtime}>
      <AnswersContext value={answers}>
        <EntranceContext value={entrance}>
          <OpenCallsContext value={open}>
            <StreamingContext value={streaming}>
              <HintProvider>
                <Frame
                  source={source}
                  diagnostics={[...compileDiagnostics, ...diagnostics]}
                  files={files}
                  gallery={gallery}
                >
                  {/* Holds the height this block last settled at while what it reads arrives (reservedHeight.ts). */}
                  <div
                    ref={blockRoot}
                    onClickCapture={notePress}
                    onKeyDownCapture={notePress}
                    style={minHeight === undefined ? undefined : { minHeight }}
                  >
                    <div ref={content} className="flex flex-col gap-3">
                      {tree}
                      {retryData === undefined ? null : (
                        <CompactButton
                          variant="outline"
                          size="sm"
                          onClick={retryData}
                          className="self-start max-md:min-h-11 pointer-coarse:min-h-11"
                        >
                          Retry
                        </CompactButton>
                      )}
                    </div>
                  </div>
                  {target.kind === "thread" && !streaming && shared !== null ? (
                    <SelectionStatus
                      threadId={target.threadId}
                      block={stateKey}
                      values={shared}
                      edited={edited}
                    />
                  ) : null}
                  {preview === null ? null : <AnswersPreview text={preview} />}
                </Frame>
              </HintProvider>
            </StreamingContext>
          </OpenCallsContext>
        </EntranceContext>
      </AnswersContext>
    </UiRuntimeContext>
  );
}

/**
 * A block's questions on its thread's answer sheet (app/reply/answerSheet.ts),
 * for ```ui blocks and apps alike: a pick is staged into the composer's
 * draft, sent at once only when the thread has no composer on screen, and
 * shown as a preview in the gallery. `position` places a question within
 * its block.
 */
export function useBlockAnswerTarget(
  target: AnswerTarget,
  stateKey: string,
  superseded: boolean,
  position: (question: string) => number,
): Answers {
  const sheet = target.kind === "thread" ? sheetFor(target.threadId) : GALLERY_SHEET;
  const block = useBlockAnswers(sheet, stateKey);
  const mode: Answers["target"] =
    target.kind === "gallery" ? "gallery" : block.composer ? "composer" : "direct";
  // A later user message after a draft emptied with this block's answers in it: they were sent.
  // `block` re-runs it when the block's answers change, so answers staged after supersession are marked too.
  useEffect(() => {
    if (superseded) sheet.supersede(stateKey);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [superseded, sheet, stateKey, block]);
  const stage = useCallback(
    async (
      question: string,
      answer: { readonly text: string; readonly selection: Selection } | null,
    ) => {
      if (answer === null) {
        sheet.withdraw(stateKey, question);
        return;
      }
      if (mode === "direct" && target.kind === "thread") {
        // No composer for the thread: the pick is the user's message, as before answers were staged.
        try {
          await target.send(answer.text);
          sheet.markSent(stateKey, question, answer.text);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
        return;
      }
      sheet.stage({
        block: stateKey,
        question,
        message: target.kind === "thread" ? target.messageId : stateKey,
        reply: target.kind === "thread" ? target.reply : null,
        fence: target.kind === "thread" ? target.fence : 0,
        position: position(question),
        text: answer.text,
        selection: answer.selection,
      });
    },
    [sheet, stateKey, mode, target, position],
  );
  return useMemo<Answers>(
    () => ({
      staged: block.staged,
      sent: block.sent,
      target: mode,
      inMessage: block.inMessage,
      stage,
    }),
    [block.staged, block.sent, mode, block.inMessage, stage],
  );
}

/** The gallery's stand-in for the composer: what this example's picks would put in the user's message. */
function AnswersPreview({ text }: { text: string }) {
  return (
    // <output> is phrasing content and can't hold this <p>.
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
    <output className="mt-3 flex min-w-0 flex-col gap-1 rounded-lg bg-surface-recessed px-3 py-2">
      <span className="text-xs font-medium leading-4 text-muted-foreground">
        In a thread, your message would get
      </span>
      <p className="m-0 whitespace-pre-wrap text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">
        {text}
      </p>
    </output>
  );
}

const NO_SOURCE_FILES: readonly SourceFile[] = [];

/**
 * Wraps the rendered content. A chat reply shows the content alone; with
 * `gallery` it sits over the gallery's footer naming the example, with its
 * source panel (FrameFooter.tsx).
 */
export function Frame({
  source,
  language = "ui",
  diagnostics,
  files = NO_SOURCE_FILES,
  gallery,
  children,
}: {
  source: string;
  language?: SourceLanguage;
  diagnostics: readonly Diagnostic[];
  /** What the spec reads with Load and Snippet. */
  files?: readonly SourceFile[];
  /** Set on the gallery page: which example this is. */
  gallery?: GalleryExample;
  children: ReactNode;
}) {
  const motion = useMotionScope();
  // data-bb-image-preview-ignore: the components size and open their own
  // images; an image-preview plugin restyling every <img> would break them.
  return gallery === undefined ? (
    <div
      {...motion}
      data-bb-image-preview-ignore=""
      className="group/genui not-prose my-3 flex flex-col gap-3"
    >
      {children}
    </div>
  ) : (
    <div
      {...motion}
      data-bb-image-preview-ignore=""
      // A <fieldset> brings form styling and semantics an example isn't.
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="group"
      aria-label={exampleTitle(gallery)}
      className="group/genui not-prose my-3 flex flex-col gap-2"
    >
      {children}
      <GalleryFooter
        example={gallery}
        source={source}
        language={language}
        files={files}
        diagnostics={diagnostics}
      />
    </div>
  );
}

/** Shown in place of a UI that cannot render, with the reason and its source. */
export function RenderFailure({
  source,
  diagnostics,
  gallery,
}: {
  source: string;
  diagnostics: readonly Diagnostic[];
  gallery?: GalleryExample;
}) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const reason =
    diagnostics.find((item) => item.severity === "error")?.message ??
    diagnostics[0]?.message ??
    "This part of the reply didn't render";
  const summary = reason.replace(
    /^`(\w+)` (.+?) must be one of (.+); got (.+)$/,
    "$1 $2 received $4. Expected $3.",
  );
  return (
    <Frame source={source} diagnostics={diagnostics} gallery={gallery}>
      <Alert variant="destructive" className="grid-cols-1 p-0 text-xs">
        <Collapsible open={open} onOpenChange={setOpen} className="min-w-0">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-describedby={`${detailsId}-reason`}
              aria-label={open ? "Hide details" : "Show details"}
              aria-controls={detailsId}
              title={reason}
              className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
            >
              <Icon name="AlertCircle" aria-hidden className="size-4 shrink-0" />
              <span id={`${detailsId}-reason`} className="flex-1 truncate font-medium">
                {summary}
              </span>
              <Icon
                name="ChevronRight"
                aria-hidden
                className={cn(
                  "size-3.5 shrink-0 transition-transform duration-150",
                  open && "rotate-90",
                )}
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent
            id={detailsId}
            className="max-h-48 overflow-y-auto px-3 pb-2 wrap-anywhere [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <DiagnosticList diagnostics={diagnostics} />
          </CollapsibleContent>
        </Collapsible>
      </Alert>
    </Frame>
  );
}
