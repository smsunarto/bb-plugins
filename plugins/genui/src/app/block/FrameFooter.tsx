// What sits under a rendered UI on the gallery page (see Frame in LiveUi.tsx):
// a footer naming the example, with Source, Copy and Open. Source opens the
// spec with numbered lines in BB's code viewer, the files it reads, and its
// diagnostics. Chat replies show no chrome under a UI.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { experimental_SourceCode as HostSourceCode } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { CompactButton } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { Icon } from "@bb-plugins/ui/icon";
import { Loading } from "../components/kit/loading";
import { ShareIcon, useShareAction } from "@bb-plugins/ui/share-button";
import { cn } from "@bb-plugins/ui/utils";
import type { Diagnostic } from "../../core/language/types";
import { copyText } from "./clipboard";
import { WithTooltip } from "../components/kit/iconButton";

/** A file the spec reads with Load or Snippet, as the source panel lists it. */
export interface SourceFile {
  /** As the reader knows it: workspace-relative in a reply, under gallery/ in the gallery. */
  readonly path: string;
  readonly kind: "Load" | "Snippet";
  readonly status: "reading" | "read" | { readonly error: string };
}

/** How the gallery names one example and shows it alone. */
export interface GalleryExample {
  /** The file in the plugin's gallery/ folder, e.g. "Compare-three.ui". */
  readonly file: string;
  readonly component: string;
  /** "three" for Compare-three.ui; null for the component's plain example. */
  readonly variant: string | null;
  /** Shows this example alone; null where it already is. */
  readonly open: (() => void) | null;
  /** Read this example's missing data again without reloading its neighbours. */
  readonly retryData?: () => void;
}

/** What the source is written in: the spec language, or an ```app block's HTML. */
export type SourceLanguage = "ui" | "html";

/** "no-receipt" → "No receipt"; the component's plain example is its default. */
export function variantName(variant: string | null): string {
  if (variant === null) return "Default";
  const words = variant.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** "Compare, Three": how screen readers name an example. */
export function exampleTitle(example: GalleryExample): string {
  return `${example.component}, ${variantName(example.variant)}`;
}

/**
 * Copies what `text()` returns, read only on click; the icon shows a check
 * for a moment after it worked. `what` names it in the toasts.
 */
function useCopy(
  text: () => string,
  what: { done: string; failed: string },
): { copied: boolean; copy(): void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
      window.clearTimeout(timer.current);
    },
    [],
  );
  return {
    copied,
    async copy() {
      const current = ++attempt.current;
      window.clearTimeout(timer.current);
      setCopied(false);
      const written = await copyText(text);
      if (current !== attempt.current) return;
      if (!written) {
        toast.error(what.failed);
        return;
      }
      toast.success(what.done);
      setCopied(true);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    },
  };
}

const SOURCE_COPY = { done: "Source copied", failed: "Couldn't copy the source" };

/** The gallery footer's quiet actions: icon and label from 32rem of width, icon alone below it (the label stays for screen readers). */
const ACTION =
  "size-9 shrink-0 px-0 text-xs [&_[data-icon-root]]:size-3.5 text-muted-foreground hover:text-foreground @lg:h-7 @lg:w-auto @lg:px-2 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";
const ACTION_LABEL = "sr-only @lg:not-sr-only";

/**
 * The gallery's footer under one example: what it is on the left, Source,
 * Copy and Open on the right. Its height never changes; Source
 * opens the panel below it, inside one bordered box with the footer as its
 * header.
 */
export function GalleryFooter({
  example,
  source,
  language,
  files,
  diagnostics,
}: {
  example: GalleryExample;
  source: string;
  language: SourceLanguage;
  files: readonly SourceFile[];
  diagnostics: readonly Diagnostic[];
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  // The panel unmounts when closed; its scroll offset lives here, so reopening it lands where the reader left it.
  const keptScroll = useRef(0);
  const { copied, copy } = useCopy(() => source, SOURCE_COPY);
  const sharePayload = useMemo(
    () => ({ title: exampleTitle(example), text: source }),
    [example, source],
  );
  const onShare = useShareAction(sharePayload);
  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <div
        className={cn(
          "@container overflow-hidden rounded-lg border transition-colors duration-150",
          open ? "border-border bg-background" : "border-transparent",
        )}
      >
        <div
          className={cn(
            "flex h-12 items-center justify-between gap-3 pl-3 pr-1 transition-colors duration-150 @lg:h-9 max-md:min-h-12 pointer-coarse:min-h-12",
            open && "bg-surface-recessed",
          )}
        >
          <div className="flex min-w-0 flex-col gap-1 @lg:flex-row @lg:items-baseline @lg:gap-3">
            <p className="m-0 truncate text-xs leading-4 text-foreground">
              <span className="font-medium">{example.component}</span>
              <span aria-hidden className="px-1 text-subtle-foreground">
                ·
              </span>
              <span className="sr-only">, </span>
              <span className="text-muted-foreground">{variantName(example.variant)}</span>
            </p>
            <span
              className="truncate font-mono text-[11px] leading-4 text-subtle-foreground"
              title={example.file}
            >
              {example.file}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <WithTooltip tip={open ? "Hide the source" : "Show the source"}>
              <CollapsibleTrigger asChild>
                <CompactButton
                  variant="ghost"
                  size="xs"
                  aria-expanded={open}
                  aria-controls={panelId}
                  className={cn(ACTION, open && "bg-state-hover text-foreground")}
                >
                  <Icon name="Code" aria-hidden className="size-3.5" />
                  <span className={ACTION_LABEL}>Source</span>
                </CompactButton>
              </CollapsibleTrigger>
            </WithTooltip>
            <WithTooltip tip="Copy the source">
              <CompactButton variant="ghost" size="xs" onClick={copy} className={ACTION}>
                <Icon name={copied ? "Check" : "Copy"} aria-hidden className="size-3.5" />
                <span className={ACTION_LABEL}>Copy</span>
              </CompactButton>
            </WithTooltip>
            {onShare !== null ? (
              <WithTooltip tip="Share the source">
                <CompactButton variant="ghost" size="xs" onClick={onShare} className={ACTION}>
                  <ShareIcon className="size-3.5" />
                  <span className={ACTION_LABEL}>Share</span>
                </CompactButton>
              </WithTooltip>
            ) : null}
            {example.open === null ? null : (
              <WithTooltip tip="Show this example alone">
                <CompactButton variant="ghost" size="xs" onClick={example.open} className={ACTION}>
                  <Icon name="ArrowUpRight" aria-hidden className="size-3.5" />
                  <span className={ACTION_LABEL}>Open</span>
                </CompactButton>
              </WithTooltip>
            )}
          </div>
        </div>
        <CollapsibleContent>
          <SourceBody
            id={panelId}
            keptScroll={keptScroll}
            name={example.file}
            source={source}
            language={language}
            files={files}
            diagnostics={diagnostics}
          />
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

/**
 * A ref callback for a scroll box that keeps its offset in `kept` across
 * unmounts. bb's viewer draws its lines a moment after it mounts, so the
 * offset goes back once the content has grown tall enough for it; the
 * reader's own wheel, touch, pointer or key input first cancels that.
 */
function useKeptScroll(kept: RefObject<number>) {
  return useCallback(
    (box: HTMLDivElement | null) => {
      if (box === null) return;
      const want = kept.current;
      let restoring = want > 0;
      const observer = new ResizeObserver(() => {
        if (!restoring) return;
        box.scrollTop = want;
        if (box.scrollTop >= want - 1) stop();
      });
      const stop = () => {
        restoring = false;
        observer.disconnect();
      };
      const onScroll = () => {
        if (!restoring) kept.current = box.scrollTop;
      };
      const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      box.addEventListener("scroll", onScroll, { passive: true });
      for (const input of inputs) box.addEventListener(input, stop, { passive: true });
      const content = box.firstElementChild;
      if (restoring && content !== null) observer.observe(content);
      return () => {
        observer.disconnect();
        box.removeEventListener("scroll", onScroll);
        for (const input of inputs) box.removeEventListener(input, stop);
      };
    },
    [kept],
  );
}

/** The panel itself: numbered source, then the files it reads and its diagnostics, where there are any. */
function SourceBody({
  id,
  keptScroll,
  name,
  source,
  language,
  files,
  diagnostics,
}: {
  id: string;
  /** The scroll offset kept while the panel is closed. */
  keptScroll: RefObject<number>;
  name: string;
  source: string;
  language: SourceLanguage;
  files: readonly SourceFile[];
  diagnostics: readonly Diagnostic[];
}) {
  // BB's viewer picks its highlighting by extension and has none for .ui; the
  // spec language is JavaScript-shaped, so its calls, strings and lambdas read right that way.
  const viewerName = language === "html" ? name : `${name}.js`;
  const scrollBox = useKeptScroll(keptScroll);
  return (
    <section id={id} aria-label={`Source of ${name}`} className="border-t border-border">
      <div ref={scrollBox} className="max-h-80 overflow-auto text-xs">
        <HostSourceCode content={source} path={viewerName} overflow="scroll" />
      </div>
      {files.length === 0 && diagnostics.length === 0 ? null : (
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 border-t border-border px-3 py-3 text-[11px] leading-4">
          {files.length === 0 ? null : (
            <>
              <dt className="text-muted-foreground">Files</dt>
              <dd className="m-0">
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {files.map((file) => (
                    <li
                      key={`${file.kind}:${file.path}`}
                      className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                    >
                      <span className="w-12 shrink-0 text-subtle-foreground">{file.kind}</span>
                      <span className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">
                        {file.path}
                      </span>
                      {file.status === "read" ? null : file.status === "reading" ? (
                        <Loading label={`Reading ${file.path}`} className="h-3 w-12 rounded-sm" />
                      ) : (
                        <span className="text-destructive">{file.status.error}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          )}
          {diagnostics.length === 0 ? null : (
            <>
              <dt className="text-muted-foreground">Diagnostics</dt>
              <dd className="m-0">
                <DiagnosticList diagnostics={diagnostics} />
              </dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}

export function DiagnosticList({ diagnostics }: { diagnostics: readonly Diagnostic[] }): ReactNode {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-xs text-muted-foreground">
      {diagnostics.map((diagnostic) => (
        <li
          key={`${diagnostic.line}:${diagnostic.column}:${diagnostic.severity}:${diagnostic.message}`}
        >
          <span className="tabular-nums">
            {diagnostic.line}:{diagnostic.column}
          </span>{" "}
          <span
            className={diagnostic.severity === "error" ? "text-destructive" : "text-warning-text"}
          >
            {diagnostic.severity}
          </span>
          : {diagnostic.message}
        </li>
      ))}
    </ul>
  );
}
