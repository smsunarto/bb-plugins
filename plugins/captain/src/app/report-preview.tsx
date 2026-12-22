import { Icon } from "@bb-plugins/ui/icon";
import { useDeckPreview } from "./triage-deck.tsx";
import { useEffect, useRef, useState } from "react";
import { TapButton } from "./banner-dismiss.tsx";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_PluginRpcCallError as PluginRpcCallError,
} from "@get-bb/plugin-sdk/app";
import { FOCUS_OUTLINE } from "./banner-tokens.ts";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { EvidenceRef } from "../contract/queue.ts";
import { PREVIEW_LIMIT, type PreviewFailure } from "../contract/preview.ts";

function allowed(url: string | null) {
  return url?.startsWith("/api/v1/plugins/captain/http/evidence?") ||
    url?.startsWith("/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=")
    ? url
    : null;
}

type Chip = NonNullable<EvidenceRef["chip"]>;
type Loaded = { url: string | null; chip: Chip | null };
// What a file turned out to be, so a card shown again starts from it. The browser keeps the pixels.
const known = new Map<string, Loaded>();
export const clearPreviewCache = () => known.clear();
const cacheKey = (captainId: string, ref: EvidenceRef) => `${captainId}:${ref.token}:${ref.id}`;

/** Before the second and the third try. */
const WAITS_MS = [1000, 4000];
type Step = "loading" | "waiting" | "checking" | "failed" | "ready";
type State = { step: Step; tries: number; file: Loaded | null };
const FRESH: State = { step: "loading", tries: 0, file: null };

/** The bb server was not reached, or a proxy in front of it answered instead. */
const unreached = (error: unknown) =>
  error instanceof PluginRpcCallError &&
  (error.code === "transport_error" || [502, 503, 504].includes(error.status ?? 0));

/** The status behind a failed `<img>`, which does not say. Null when the server cannot be reached. */
const statusOf = (url: string, signal: AbortSignal) =>
  fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }).then(
    ({ status, body }) => {
      void body?.cancel();
      return status;
    },
    () => null,
  );

/**
 * One file in one place. A try asks the server what the file is, then an `<img>` loads
 * it. Nothing interrupts a try: a slow image keeps its one request.
 */
function useFile(captainId: string, ref: EvidenceRef) {
  const { token, id } = ref;
  const key = cacheKey(captainId, ref);
  const [state, setState] = useState<State>(() => {
    const file = known.get(key);
    return file ? { step: file.chip ? "ready" : "loading", tries: 0, file } : FRESH;
  });
  const request = useCaptainMutation("reportPreview").mutate;
  const report = useCaptainMutation("reportPreviewResult").mutate;
  const save = (result: { loaded: true } | { loaded: false; reason: PreviewFailure }) =>
    void report({ captainId, token, id, ...result }).catch(() => undefined);
  function fail(reason: PreviewFailure | null) {
    setState({ ...state, step: "failed" });
    if (reason) save({ loaded: false, reason });
  }

  async function ask(signal: AbortSignal) {
    // StrictMode drops its trial mount before this resumes.
    await Promise.resolve();
    if (signal.aborted) return;
    try {
      const result = await request({ captainId, token, id });
      if (signal.aborted) return;
      const url = allowed(result.url);
      if (result.kind === "file") {
        const file = { url, chip: result };
        known.set(key, file);
        setState({ ...state, step: "ready", file });
      } else if (!url || result.size > PREVIEW_LIMIT) fail("not allowed");
      else setState({ ...state, file: { url, chip: null } });
    } catch (error) {
      if (signal.aborted) return;
      if (unreached(error) && state.tries < WAITS_MS.length)
        setState({ ...state, step: "waiting" });
      else fail(null);
    }
  }
  async function check(url: string, signal: AbortSignal) {
    const status = await statusOf(url, signal);
    if (signal.aborted) return;
    if (status === null) fail(null);
    else if (status >= 400) fail(`HTTP ${status}`);
    else if (state.tries > WAITS_MS.length) fail("decode failed");
    // It answers now, so one more try tells a passed outage from a broken image.
    else setState({ ...state, step: "loading", tries: state.tries + 1 });
  }
  useEffect(() => {
    const end = new AbortController();
    const { signal } = end;
    const { step, tries, file } = state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (step === "loading" && !file) void ask(signal);
    if (step === "checking") void check(file!.url!, signal);
    if (step === "waiting")
      timer = setTimeout(
        () => setState({ step: "loading", tries: tries + 1, file: null }),
        WAITS_MS[tries],
      );
    if (step === "waiting" || step === "failed")
      window.addEventListener("online", () => setState(FRESH), { signal });
    return () => {
      clearTimeout(timer);
      end.abort();
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- each state runs its own step once
  }, [state]);

  return {
    ...state,
    /** Shown before, so the browser can paint it at once. */
    shown: known.has(key),
    retry: () => setState(FRESH),
    onLoad() {
      if (state.step !== "loading") return;
      setState({ ...state, step: "ready" });
      if (known.has(key)) return;
      known.set(key, state.file!);
      save({ loaded: true });
    },
    onError() {
      known.delete(key);
      setState({ ...state, step: state.tries < WAITS_MS.length ? "waiting" : "checking" });
    },
  };
}

function FileChip({ captainId, file }: { captainId: string; file: EvidenceRef }) {
  const { file: loaded, step, retry } = useFile(captainId, file);
  const failed = step === "failed";
  const { fileName, mime, size } = (loaded?.chip ?? file.chip)!;
  const url = loaded?.url;
  const ext = fileName.includes(".") ? fileName.split(".").pop() : "";
  const type = ext && /^[a-z0-9]{1,8}$/iu.test(ext) ? ext.toUpperCase() : "FILE";
  const label = type + (size === null ? "" : " · " + Math.ceil(size / 1024) + " KB");
  const title =
    fileName + " · " + mime + " · " + label + (loaded && !url ? " · Unavailable locally" : "");
  const style =
    "inline-flex min-h-8 min-w-0 max-w-full items-center gap-2 rounded-md border bg-muted px-2 text-xs max-md:min-h-11 pointer-coarse:min-h-11 ";
  const content = (
    <>
      <Icon name="FileText" aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 truncate" title={title}>
        {fileName}
      </span>
      <span className="shrink-0 whitespace-nowrap text-muted-foreground">
        {failed ? "Retry" : label}
      </span>
    </>
  );
  if (failed)
    return (
      <button
        type="button"
        title={title}
        className={style + "hover:bg-accent " + FOCUS_OUTLINE}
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
      className={style + "hover:bg-accent " + FOCUS_OUTLINE}
    >
      {content}
    </a>
  ) : (
    <span className={style} title={title}>
      {content}
    </span>
  );
}

const TILE = "size-16 shrink-0 overflow-hidden rounded-md border bg-muted";
type TileProps = {
  captainId: string;
  file: EvidenceRef;
  number: string;
  open: (button: HTMLButtonElement) => void;
  onReady: (src: string) => void;
  onChip: () => void;
};
function ImageTile({ captainId, file: ref, number, open, onReady, onChip }: TileProps) {
  const { step, tries, file, shown, retry, onLoad, onError } = useFile(captainId, ref);
  const src = file?.chip ? null : file?.url;
  useEffect(() => {
    if (step !== "ready") return;
    if (src) onReady(src);
    else onChip();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- tells the row once
  }, [step]);
  if (step === "failed")
    return (
      <TapButton
        className={TILE + " px-1 text-warning-text"}
        aria-label={"Retry evidence " + number}
        onClick={retry}
      >
        <span className="min-w-0 truncate">Retry</span>
      </TapButton>
    );
  const ready = step === "ready";
  return (
    <button
      type="button"
      disabled={!ready}
      className={TILE + " relative enabled:hover:opacity-90 " + FOCUS_OUTLINE}
      aria-label={"Open evidence " + number}
      onClick={(event) => open(event.currentTarget)}
    >
      {src && (ready || step === "loading") && (
        <img
          key={tries}
          className={"size-full object-cover" + (shown ? "" : " invisible")}
          src={src}
          alt={"Report evidence " + number}
          onLoad={onLoad}
          onError={onError}
        />
      )}
    </button>
  );
}

type PreviewProps = { captainId: string; evidence: EvidenceRef[] };
export function ReportPreview({
  captainId,
  evidence,
}: {
  captainId: string;
  evidence: EvidenceRef[] | undefined;
}) {
  if (!evidence?.length) return null;
  // An updated list may replace a file while its request is outstanding.
  return (
    <PreviewFiles
      key={JSON.stringify([captainId, evidence])}
      captainId={captainId}
      evidence={evidence}
    />
  );
}
function PreviewFiles({ captainId, evidence }: PreviewProps) {
  const [active, select] = useState<number | null>(null);
  const [images, setImages] = useState<Record<number, string>>({});
  // The server names the chips up front, so both rows have their final shape at once.
  const [chips] = useState(() =>
    evidence.flatMap((ref, i) =>
      ref.chip || known.get(cacheKey(captainId, ref))?.chip ? [i] : [],
    ),
  );
  // An expected image that turned out to be a file joins the chips and leaves its space empty.
  const [late, setLate] = useState<number[]>([]);
  const opener = useRef<HTMLButtonElement>(null);
  useDeckPreview(active !== null);

  const count = evidence.length;
  const tiles = evidence.flatMap((_, i) => (chips.includes(i) ? [] : [i]));
  const last = Math.max(...tiles.filter((i) => !late.includes(i)));
  const loaded = Object.keys(images).map(Number);
  const pos = active === null ? -1 : loaded.indexOf(active);
  const row = "flex min-w-0 max-w-full flex-wrap items-center gap-1.5";
  return (
    <div className="col-span-full flex w-full min-w-0 basis-full flex-col items-start gap-1.5">
      {tiles.length > late.length && (
        <div className={row}>
          {tiles.map((i) =>
            late.includes(i) ? (
              i < last && <span key={i} aria-hidden className="size-16" />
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
                onChip={() => setLate((old) => [...old, i])}
              />
            ),
          )}
        </div>
      )}
      {chips.length + late.length > 0 && (
        <div className={row}>
          {[...chips, ...late].map((i) => (
            <FileChip key={i} captainId={captainId} file={evidence[i]!} />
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
