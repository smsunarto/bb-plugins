import { Icon } from "@bb-plugins/ui/icon";
import { useDeckPreview } from "./triage-deck.tsx";
import { useContext, useEffect, useRef, useState } from "react";
import { experimental_ImageLightbox as ImageLightbox } from "@get-bb/plugin-sdk/app";
import { usePageVisible } from "./banner-actions.tsx";
import { SurfaceLive } from "./elapsed.tsx";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { Evidence, EvidenceRef, FileChip as Chip } from "../contract/queue.ts";
import { notAboutFile, PREVIEW_LIMIT, type PreviewFailure } from "../contract/preview.ts";

function allowed(url: string | null) {
  return url?.startsWith("/api/v1/plugins/captain/http/evidence?") ||
    url?.startsWith("/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=")
    ? url
    : null;
}
const validSize = (size: number) => Number.isSafeInteger(size) && size > 0 && size <= PREVIEW_LIMIT;

type Loaded = { url: string | null; chip: Chip | null };
// Images this page has shown, so a card shown again paints them at once from the browser's cache.
const known = new Map<string, Loaded>();
export const clearPreviewCache = () => known.clear();
const cacheKey = (captainId: string, ref: EvidenceRef) => `${captainId}:${ref.token}:${ref.id}`;

/** After the first and the second failed try. */
const WAITS_MS = [1000, 4000];
/** After every later one, until the server answers. Paused while nobody can see the file. */
const OUTAGE_WAIT_MS = 15_000;
type Step = "loading" | "waiting" | "checking" | "failed" | "ready";
type State = {
  step: Step;
  /** Failed tries so far. */
  tries: number;
  file: Loaded | null;
  /** The server served the image after its last failure, so one more failure is the image's own. */
  answered: boolean;
};
const FRESH: State = { step: "loading", tries: 0, file: null, answered: false };

/** The status behind a failed `<img>`, which does not say. Null when it is not about the image. */
const statusOf = (url: string, signal: AbortSignal) =>
  fetch(url, {
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }).then(
    ({ status, type, headers, body }) => {
      void body?.cancel();
      // A sign-in redirect, or a page where the image should be.
      const page =
        type === "opaqueredirect" || /text\/html/iu.test(headers.get("Content-Type") ?? "");
      return page || notAboutFile(status) ? null : status;
    },
    () => null,
  );

/**
 * One file in one place. A try asks the server what the file is, then an `<img>` loads
 * it. Nothing interrupts a try: a slow image keeps its one request. Only an answer about
 * the image itself fails the file. Anything else is an outage, and the file keeps trying.
 */
function useFile(captainId: string, ref: EvidenceRef, start?: Loaded) {
  const { token, id } = ref;
  const [state, setState] = useState<State>(() =>
    start ? { ...FRESH, step: start.chip ? "ready" : "loading", file: start } : FRESH,
  );
  const { step, tries, file, answered } = state;
  /** The browser has the image, or is loading it. */
  const placed = !!file && (step === "loading" || step === "ready");
  const request = useCaptainMutation("reportPreview").mutate;
  const report = useCaptainMutation("reportPreviewResult").mutate;
  const save = (result: { loaded: true } | { loaded: false; reason: PreviewFailure }) =>
    void report({ captainId, token, id, ...result }).catch(() => undefined);
  const visible = usePageVisible();
  const live = useContext(SurfaceLive) && visible;
  // A new object each time: React ignores the one it holds, so a hung first call would stay.
  const restart = () => setState({ ...FRESH });
  const wait = () => setState({ ...FRESH, step: "waiting", tries: tries + 1 });
  function fail(reason: PreviewFailure) {
    setState({ ...state, step: "failed" });
    save({ loaded: false, reason });
  }

  async function ask(signal: AbortSignal) {
    // StrictMode drops its trial mount before this resumes.
    await Promise.resolve();
    if (signal.aborted) return;
    try {
      const result = await request({ captainId, token, id });
      if (signal.aborted) return;
      const url = allowed(result.url);
      if (result.kind === "file")
        setState({ ...state, step: "ready", file: { url, chip: result } });
      else if (!url || !validSize(result.size)) fail("not allowed");
      else setState({ ...state, file: { url, chip: null } });
    } catch {
      if (!signal.aborted) wait();
    }
  }
  async function check(url: string, signal: AbortSignal) {
    const status = await statusOf(url, signal);
    if (signal.aborted) return;
    if (status === null) wait();
    else if (status >= 400) fail(`HTTP ${status}`);
    else if (answered) fail("decode failed");
    // It answers now, so one more try tells a passed outage from a broken image.
    else setState({ ...state, step: "loading", answered: true });
  }
  useEffect(() => {
    const end = new AbortController();
    const { signal } = end;
    if (step === "loading" && !file) void ask(signal);
    if (step === "checking") void check(file!.url!, signal);
    if (!placed) window.addEventListener("online", restart, { signal });
    return () => end.abort();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- each state runs its own step once
  }, [state]);
  const again = () => setState({ ...state, step: "loading" });
  useEffect(() => {
    if (step !== "waiting" || !live) return;
    const timer = setTimeout(again, WAITS_MS[tries - 1] ?? OUTAGE_WAIT_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- one wait for each state
  }, [state, live]);
  useEffect(() => {
    // Back in view: try at once. A file that just mounted is never waiting.
    if (step === "waiting" && live) again();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- runs only when the view changes
  }, [live]);

  return {
    step,
    file,
    placed,
    /** Shows Retry: the file failed, or the server has been away for longer than a moment. */
    failed: step === "failed" || (!placed && tries > WAITS_MS.length),
    retry: restart,
    onLoad() {
      if (step !== "loading") return;
      setState({ ...state, step: "ready" });
      known.set(cacheKey(captainId, ref), file!);
      // Any page may have saved a failure since this one last showed the image.
      save({ loaded: true });
    },
    onError() {
      known.delete(cacheKey(captainId, ref));
      if (tries < WAITS_MS.length) wait();
      else setState({ ...state, step: "checking" });
    },
  };
}

/**
 * A failed file keeps its frame and says Retry in amber, as a tile or as a chip. It drops
 * the muted fill, on which the amber is under 4.5:1 in bb's light theme.
 */
const RETRY_INK = "text-warning-text";
const RETRY_BOX = "hover:underline ";
type ChipProps = { captainId: string; file: EvidenceRef; chip: Chip; start?: Loaded | undefined };
function FileChip({ captainId, file, chip, start }: ChipProps) {
  const { file: loaded, failed, retry } = useFile(captainId, file, start);
  const { fileName, mime, size } = loaded?.chip ?? chip;
  const url = loaded?.url;
  const ext = fileName.includes(".") ? fileName.split(".").pop() : "";
  const type = ext && /^[a-z0-9]{1,8}$/iu.test(ext) ? ext.toUpperCase() : "FILE";
  const label = type + (size === null ? "" : " · " + Math.ceil(size / 1024) + " KB");
  const title =
    fileName + " · " + mime + " · " + label + (loaded && !url ? " · Unavailable locally" : "");
  const style =
    "inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 rounded-md border px-2 text-xs max-md:min-h-11 pointer-coarse:min-h-11 ";
  const content = (
    <>
      <Icon name="FileText" aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate" title={title}>
        {fileName}
      </span>
      <span
        className={"shrink-0 whitespace-nowrap " + (failed ? RETRY_INK : "text-muted-foreground")}
      >
        {failed ? "Retry" : label}
      </span>
    </>
  );
  if (failed)
    return (
      <button
        type="button"
        title={title}
        className={style + RETRY_BOX + FOCUS_OUTLINE}
        onClick={retry}
      >
        {content}
      </button>
    );
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={style + "bg-muted hover:bg-accent " + FOCUS_OUTLINE}
    >
      {content}
    </a>
  ) : (
    <span className={style + "bg-muted"} title={title}>
      {content}
    </span>
  );
}

const TILE = "relative size-16 shrink-0 overflow-hidden rounded-md border ";
type TileProps = {
  captainId: string;
  file: EvidenceRef;
  number: string;
  open: (button: HTMLButtonElement) => void;
  onReady: (src: string) => void;
  onChip: (file: Loaded) => void;
};
function ImageTile({ captainId, file: ref, number, open, onReady, onChip }: TileProps) {
  const [start] = useState(() => known.get(cacheKey(captainId, ref)));
  const { step, file, placed, failed, retry, onLoad, onError } = useFile(captainId, ref, start);
  const src = file?.chip ? null : file?.url;
  const ready = step === "ready";
  useEffect(() => {
    if (!ready) return;
    if (src) onReady(src);
    else onChip(file!);
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- tells the row once
  }, [ready]);
  return (
    <button
      type="button"
      disabled={!ready && !failed}
      className={TILE + (failed ? RETRY_BOX : "bg-muted enabled:hover:opacity-90 ") + FOCUS_OUTLINE}
      aria-label={(failed ? "Retry" : "Open") + " evidence " + number}
      onClick={(event) => (failed ? retry() : open(event.currentTarget))}
    >
      {failed && <span className={"text-xs " + RETRY_INK}>Retry</span>}
      {src && placed && (
        <img
          // An image shown before paints at once. Any other stays hidden until it is whole.
          className={"size-full object-cover" + (ready || file === start ? "" : " invisible")}
          src={src}
          alt={"Report evidence " + number}
          onLoad={onLoad}
          onError={onError}
        />
      )}
    </button>
  );
}

export function ReportPreview({ captainId, files }: { captainId: string; files: Evidence }) {
  const { evidence, evidenceChips = [] } = files;
  if (!evidence?.length) return null;
  // An updated list may replace a file while its request is outstanding.
  return (
    <PreviewFiles
      key={JSON.stringify([captainId, evidence, evidenceChips])}
      captainId={captainId}
      evidence={evidence}
      named={evidenceChips}
    />
  );
}
type PreviewProps = { captainId: string; evidence: EvidenceRef[]; named: (Chip | null)[] };
function PreviewFiles({ captainId, evidence, named }: PreviewProps) {
  const [active, select] = useState<number | null>(null);
  const [images, setImages] = useState<Record<number, string>>({});
  // An expected image that turned out to be a file joins the chips and leaves its space empty.
  const [late, setLate] = useState<ReadonlyMap<number, Loaded>>(new Map());
  const opener = useRef<HTMLButtonElement>(null);
  useDeckPreview(active !== null);

  const count = evidence.length;
  // The server names the chips up front, so both rows have their final shape at once.
  const tiles = evidence.flatMap((_, i) => (named[i] ? [] : [i]));
  const last = Math.max(...tiles.filter((i) => !late.has(i)));
  const chips = [
    ...named.flatMap((chip, i) => (chip ? [{ i, chip, start: undefined }] : [])),
    ...[...late].map(([i, start]) => ({ i, chip: start.chip!, start })),
  ];
  const loaded = Object.keys(images).map(Number);
  const pos = active === null ? -1 : loaded.indexOf(active);
  const row = "flex min-w-0 max-w-full flex-wrap items-center gap-1.5";
  return (
    <div className="col-span-full flex w-full min-w-0 basis-full flex-col items-start gap-1.5">
      {last >= 0 && (
        <div className={row}>
          {tiles.map((i) =>
            late.has(i) ? (
              i < last && <span key={i} aria-hidden className="size-16 shrink-0" />
            ) : (
              <ImageTile
                key={i}
                captainId={captainId}
                file={evidence[i]!}
                number={`${i + 1} of ${count}`}
                open={(button) => {
                  opener.current = button;
                  select(i);
                }}
                onReady={(src) => setImages((old) => ({ ...old, [i]: src }))}
                onChip={(file) => setLate((old) => new Map(old).set(i, file))}
              />
            ),
          )}
        </div>
      )}
      {chips.length > 0 && (
        <div className={row}>
          {chips.map(({ i, ...chip }) => (
            <FileChip key={i} captainId={captainId} file={evidence[i]!} {...chip} />
          ))}
        </div>
      )}
      {active !== null && (
        <div>
          <span hidden data-captain-lightbox="" />
          <ImageLightbox
            isOpen
            mediaType="image"
            imageSrc={images[active]!}
            imageAlt={`Report evidence ${active + 1} of ${count}`}
            title={`Evidence ${active + 1} of ${count}`}
            hasMultipleImages={loaded.length > 1}
            navigationStatus={`${pos + 1} / ${loaded.length}`}
            previousDisabled={pos === 0}
            nextDisabled={pos === loaded.length - 1}
            onPrevious={() => select(loaded[pos - 1] ?? active)}
            onNext={() => select(loaded[pos + 1] ?? active)}
            onClose={() => {
              select(null);
              requestAnimationFrame(() => opener.current?.focus());
            }}
          />
        </div>
      )}
    </div>
  );
}
