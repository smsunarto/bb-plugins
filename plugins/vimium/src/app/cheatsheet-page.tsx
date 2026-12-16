import { Fragment, useEffect, useRef, useState, type ReactElement } from "react";
import { experimental_usePluginId, useSdk } from "@get-bb/plugin-sdk/app";
import {
  CHEATSHEET,
  boundShortcut,
  keybindingPlatform,
  shortcutLabel,
  type CheatsheetEntry,
  type CheatsheetSection,
  type KeybindingOverride,
} from "./cheatsheet.ts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@bb-plugins/ui/card";
import { Kbd, KbdGroup } from "@bb-plugins/ui/kbd";
import { Skeleton } from "@bb-plugins/ui/skeleton";

const PLATFORM = keybindingPlatform(navigator.platform);

/** The user's saved keyboard bindings, or null until they load. */
function useKeybindingOverrides(): readonly KeybindingOverride[] | null {
  const sdk = useSdk();
  const [overrides, setOverrides] = useState<readonly KeybindingOverride[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    sdk.system
      .config({ signal: controller.signal })
      .then((config) => setOverrides(config.keybindingOverrides))
      .catch(() => {
        if (!controller.signal.aborted) setOverrides([]);
      });
    return () => controller.abort();
  }, [sdk]);
  return overrides;
}

interface ResolvedEntry {
  /** Null while the bindings load; empty when unbound. */
  readonly keys: readonly string[] | null;
  readonly oneOf?: true;
  readonly action: string;
}

function Keys({ entry }: { entry: ResolvedEntry }): ReactElement {
  if (entry.keys === null) return <Skeleton aria-hidden className="size-5 rounded" />;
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
  const overrides = useKeybindingOverrides();
  // The page is opened from the keyboard, so it takes focus: Space, Page Down and the
  // arrows then scroll it, as `j` and `k` do through Vimium's own scroll keys.
  const scrollerRef = useRef<HTMLElement>(null);
  useEffect(() => scrollerRef.current?.focus({ preventScroll: true }), []);
  const resolve = (entry: CheatsheetEntry): ResolvedEntry => {
    if ("shortcut" in entry)
      return { action: entry.action, keys: [shortcutLabel(entry.shortcut, PLATFORM === "mac")] };
    if (!("command" in entry)) return entry;
    if (overrides === null) return { action: entry.action, keys: null };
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
        <div className="columns-1 gap-4 @2xl:columns-2 @5xl:columns-3">
          {CHEATSHEET.map((section) => (
            <Section key={section.title} section={section} resolve={resolve} />
          ))}
        </div>
      </div>
    </section>
  );
}
