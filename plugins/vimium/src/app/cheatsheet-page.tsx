import { Fragment, useEffect, useRef, useState, type ReactElement } from "react";
import {
  experimental_usePluginId,
  useRealtimeConnectionState,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import {
  CHEATSHEET,
  boundShortcut,
  keybindingPlatform,
  shortcutLabel,
  type CheatsheetEntry,
  type CheatsheetSection,
  type KeybindingOverride,
} from "./cheatsheet.ts";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@bb-plugins/ui/card";
import { Kbd, KbdGroup } from "@bb-plugins/ui/kbd";
import { Skeleton } from "@bb-plugins/ui/skeleton";

const PLATFORM = keybindingPlatform(navigator.platform);

/** The user's saved keyboard bindings, null until they load. */
function useKeybindingOverrides() {
  const sdk = useSdk();
  const connected = useRealtimeConnectionState() === "connected";
  const [overrides, setOverrides] = useState<readonly KeybindingOverride[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Naming the attempt that failed lets the next one start without its failure.
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);
  const [wasConnected, setWasConnected] = useState(connected);
  // A returning connection reads again. Losing it reads nothing.
  if (connected !== wasConnected) {
    setWasConnected(connected);
    if (connected) setAttempt(attempt + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    sdk.system
      .config({ signal: controller.signal })
      .then((config) => {
        if (!controller.signal.aborted) setOverrides(config.keybindingOverrides);
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedAttempt(attempt);
      });
    return () => controller.abort();
  }, [sdk, attempt]);
  return {
    overrides,
    /** Bindings read earlier stay up when a later read fails. */
    failed: failedAttempt === attempt && overrides === null,
    retry: () => setAttempt((current) => current + 1),
  };
}

interface ResolvedEntry {
  /** Empty when unbound; otherwise "loading", or "unknown" once the bindings could not be read. */
  readonly keys: readonly string[] | "loading" | "unknown";
  readonly oneOf?: true;
  readonly action: string;
}

function Keys({ entry }: { entry: ResolvedEntry }): ReactElement {
  if (entry.keys === "unknown") return <span className="text-xs text-muted-foreground">—</span>;
  if (entry.keys === "loading") return <Skeleton aria-hidden className="size-5 rounded" />;
  if (entry.keys.length === 0)
    return <span className="text-xs text-muted-foreground">Unbound</span>;
  const keys = entry.keys;
  return (
    <KbdGroup className="max-w-full flex-wrap">
      {keys.map((key, index) => (
        <Fragment key={key}>
          {index > 0 && !entry.oneOf && <span className="text-xs text-muted-foreground">then</span>}
          {key.split("+").map((part, partIndex) => (
            <Fragment key={part}>
              {partIndex > 0 && <span className="text-xs text-muted-foreground">+</span>}
              <Kbd>{part}</Kbd>
            </Fragment>
          ))}
        </Fragment>
      ))}
    </KbdGroup>
  );
}

function Section({
  section,
  resolve,
}: {
  section: CheatsheetSection;
  resolve: (entry: CheatsheetEntry) => ResolvedEntry;
}): ReactElement {
  return (
    <Card className="mb-4 break-inside-avoid gap-3 [--card-spacing:1rem] last:mb-0">
      <CardHeader className="gap-1">
        <CardTitle className="text-sm">
          <h2>{section.title}</h2>
        </CardTitle>
        {section.note && <CardDescription className="text-xs">{section.note}</CardDescription>}
      </CardHeader>
      <CardContent className="@container/shortcuts">
        <dl className="grid min-w-0 grid-cols-1 items-center gap-x-3 gap-y-1 @min-[16rem]/shortcuts:grid-cols-[fit-content(45%)_minmax(0,1fr)] @min-[16rem]/shortcuts:gap-y-2">
          {section.entries.map((entry) => (
            <Fragment key={entry.action}>
              <dt className="min-w-0 mt-2 first:mt-0 @min-[16rem]/shortcuts:mt-0">
                <Keys entry={resolve(entry)} />
              </dt>
              <dd className="min-w-0 truncate text-sm text-foreground" title={entry.action}>
                {entry.action}
              </dd>
            </Fragment>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

export function CheatsheetPage(): ReactElement {
  const pluginId = experimental_usePluginId();
  const { overrides, failed, retry } = useKeybindingOverrides();
  // The page is opened from the keyboard, so it takes focus: Space, Page Down and the
  // arrows then scroll it, as `j` and `k` do through Vimium's own scroll keys.
  const scrollerRef = useRef<HTMLElement>(null);
  useEffect(() => scrollerRef.current?.focus({ preventScroll: true }), []);
  const resolve = (entry: CheatsheetEntry): ResolvedEntry => {
    if ("shortcut" in entry)
      return { action: entry.action, keys: [shortcutLabel(entry.shortcut, PLATFORM === "mac")] };
    if (!("command" in entry)) return entry;
    if (overrides === null) return { action: entry.action, keys: failed ? "unknown" : "loading" };
    const shortcut = boundShortcut(`plugin:${pluginId}/${entry.command.id}`, overrides, PLATFORM);
    return {
      action: entry.action,
      keys: shortcut === null ? [] : [shortcutLabel(shortcut, PLATFORM === "mac")],
    };
  };
  return (
    // Under bb Monokai on a phone the page runs under the home indicator and pads its end by it.
    <section
      ref={scrollerRef}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll region must be focusable to scroll by keyboard
      tabIndex={0}
      aria-label="Vimium Cheatsheet"
      data-vimium-cheatsheet=""
      className="@container outline-none h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] overflow-y-auto overscroll-contain p-4 pb-[calc(1rem+var(--plugin-page-bottom-inset,0px))] md:p-5 md:pb-[calc(1.25rem+var(--plugin-page-bottom-inset,0px))]"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          Single keys work anywhere outside a text field. Inside one, every key is typing; press
          Escape to leave the composer first.
        </p>
        {failed && (
          <div role="alert" className="flex items-center gap-3 text-sm text-warning-text">
            <span className="min-w-0 truncate" title="Your shortcuts could not be loaded.">
              Your shortcuts could not be loaded.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              onClick={retry}
            >
              Retry
            </Button>
          </div>
        )}
        <div className="columns-1 gap-4 @2xl:columns-2 @5xl:columns-3">
          {CHEATSHEET.map((section) => (
            <Section key={section.title} section={section} resolve={resolve} />
          ))}
        </div>
      </div>
    </section>
  );
}
