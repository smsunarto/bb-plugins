// Adapted from T3 Code's ProviderModelPicker.tsx, ModelPickerContent.tsx,
// ModelPickerSidebar.tsx and ModelListRow.tsx. On a phone the picker opens as a bottom sheet,
// like the effort panel, without the search box, whose keyboard would cover the list.
import { findCatalogModel, type CatalogModel, type CatalogProvider } from "../../core/catalog";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { experimental_ProviderIcon as ProviderIcon } from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Button } from "@bb-plugins/ui/button";
import { isImeComposing, isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import { useCloseWhenAnchorDetaches } from "@bb-plugins/ui/overlay-anchor";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { MobileTrigger, ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import { shared } from "../window";
import type { ModelCatalog } from "./catalog";
import { modelLabel } from "../../core/model-label";
import { TooltipHint } from "../composer/LongPressHint";
import { starKey } from "../../contract/starred-models";
import { useStarredModels } from "./useStarredModels";
import { FanoutPickerToolbar } from "../fanout/FanoutPickerToolbar";
import type { ModelPickerFanoutProps } from "../../core/fanout";
import { rankModelSearch } from "../../core/model-search";

type Tab = "favorites" | string;

/** The rows one tab or search has shown, in order, and the model highlighted by hand. */
interface Shown {
  keys: ReadonlySet<string>;
  highlight?: string;
}
const NOT_SHOWN: Shown = { keys: new Set() };

interface PickerItem {
  key: string;
  provider: CatalogProvider;
  model: CatalogModel;
  isFavorite: boolean;
  /** Listed by another machine; shown until this one lists its provider, never applied. */
  disabled: boolean;
}

const JUMP_KEY_COUNT = 9;
// Rendered heights in `--spacing` units (4px), as in T3 Code: rows, the gap
// between rows, and the search box plus list padding and border.
const ONE_LINE_ROW_UNITS = 8;
const TWO_LINE_ROW_UNITS = 12;
const ROW_SEPARATOR_UNITS = 1;
const LIST_CHROME_UNITS = 12;
const MAX_HEIGHT_UNITS = 86;

function isMacPlatform() {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
}

/** Ctrl+D (⌘D on a Mac) stars or unstars the highlighted model. */
function isFavoriteShortcut(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  const modifier = isMacPlatform() ? event.metaKey : event.ctrlKey;
  return modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "d";
}

/** Left on an empty search, or Shift+Tab, moves focus from the search box to the provider rail. */
function isRailKey(event: ReactKeyboardEvent<HTMLInputElement>, queryEmpty: boolean): boolean {
  return (event.key === "ArrowLeft" && queryEmpty) || (event.key === "Tab" && event.shiftKey);
}

/** Focuses the rail's selected tab, or its first enabled one; false when there is none. */
function focusRail(input: HTMLElement): boolean {
  const rail = input
    .closest("[data-t3-model-picker]")
    ?.querySelector("[data-t3-model-picker-rail]");
  const button =
    rail?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
    rail?.querySelector<HTMLButtonElement>("button:not(:disabled)");
  if (!button) return false;
  button.focus();
  return true;
}

function jumpLabel(index: number) {
  return isMacPlatform() ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

function pickerItems(
  catalog: ModelCatalog,
  providerId: string | undefined,
  favorites: ReadonlySet<string>,
) {
  const allItems: PickerItem[] = [];
  const pending: CatalogProvider[] = [];
  const failed: CatalogProvider[] = [];
  const heights = new Map<Tab, number>();
  let tallest = 0;
  const addRow = (tab: Tab, units: number) => {
    const previous = heights.get(tab) ?? 0;
    const height = previous + units + (previous ? ROW_SEPARATOR_UNITS : 0);
    heights.set(tab, height);
    tallest = Math.max(tallest, height);
  };
  for (const provider of catalog.providers) {
    if (!provider.available && provider.id !== providerId) continue;
    const entry = catalog.catalogFor(provider.id);
    if (entry.status === "loading") pending.push(provider);
    if (entry.status === "error") failed.push(provider);
    const disabled = catalog.pickable(provider.id).length === 0;
    for (const model of entry.models) {
      const key = starKey(provider.id, model.model);
      const isFavorite = favorites.has(key);
      allItems.push({ key, provider, model, isFavorite, disabled });
      addRow(provider.id, ONE_LINE_ROW_UNITS);
      if (isFavorite) addRow("favorites", TWO_LINE_ROW_UNITS);
    }
  }
  return {
    allItems,
    pending,
    failed,
    // Room for a full list while one is on its way.
    height:
      pending.length || !catalog.providers.length
        ? MAX_HEIGHT_UNITS
        : Math.min(tallest + LIST_CHROME_UNITS, MAX_HEIGHT_UNITS),
  };
}

export function ModelPicker(props: {
  catalog: ModelCatalog;
  providerId: string | undefined;
  model: string | undefined;
  disabled?: boolean;
  fanout?: ModelPickerFanoutProps;
  onSelect(providerId: string, model: string): void;
}) {
  const { catalog } = props;
  // The same breakpoint at which the effort panel renders as a bottom sheet.
  const isSheet = useIsCompactViewport();
  const [open, setOpen] = useState(false);
  // The sheet keeps its contents mounted after it first opens; a new key per opening starts
  // each one on the current provider's tab, as the popover does.
  const [openings, setOpenings] = useState(0);
  const setOpenUnlessDisabled = (next: boolean) => {
    const opening = next && !props.disabled;
    if (opening && !open) setOpenings((count) => count + 1);
    setOpen(opening);
  };
  // Close when BB hides the composer, as it does while the agent waits on a question.
  const triggerRef = useCloseWhenAnchorDetaches<HTMLButtonElement>(null, open, setOpen);
  // Named from the directory too: a provider disabled in Settings keeps the thread's trigger.
  const activeProvider = catalog.describe(props.providerId);
  const activeModel = props.providerId
    ? findCatalogModel(catalog.catalogFor(props.providerId).models, props.model)
    : undefined;
  // A disabled provider lists no models, so its last listed name, or else the model's id.
  const baseTriggerLabel = modelLabel(
    props.providerId,
    activeModel?.displayName ??
      (props.model
        ? ((props.providerId && shared.catalog.listedName(props.providerId, props.model)) ??
          props.model)
        : "Choose model"),
  );
  const fanoutCount = props.fanout?.targets.length ?? 0;
  const triggerLabel =
    fanoutCount >= 2 ? `${baseTriggerLabel} +${fanoutCount - 1}` : baseTriggerLabel;
  // Load while open, and again once a late routing or provider list arrives.
  const loadAll = useEffectEvent(() => catalog.loadAll());
  useEffect(() => {
    if (open) loadAll();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- revision reloads once a late list arrives.
  }, [open, catalog.revision]);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      disabled={props.disabled}
      aria-label={triggerLabel}
      data-t3-model-picker-trigger=""
      className="min-w-0 max-w-48 shrink justify-between whitespace-nowrap sm:max-w-56"
    >
      <span className="flex min-w-0 flex-1 items-center gap-1">
        {activeProvider ? (
          <ProviderIcon
            providerKind="agent"
            provider={activeProvider}
            className="size-4 shrink-0"
            aria-hidden
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate" data-t3-model-picker-label="">
          {triggerLabel}
        </span>
      </span>
    </button>
  );
  const content = (
    <ModelPickerContent
      key={isSheet ? openings : undefined}
      catalog={catalog}
      providerId={props.providerId}
      model={activeModel?.model ?? props.model}
      sheet={isSheet}
      fanout={props.fanout}
      onSelect={(providerId, model) => {
        props.onSelect(providerId, model);
        setOpen(false);
      }}
    />
  );

  if (isSheet) {
    return (
      <>
        <TooltipHint label={triggerLabel} header={{ title: "Model", description: triggerLabel }}>
          <MobileTrigger asChild open={open} onOpenChange={setOpenUnlessDisabled} haspopup="dialog">
            {trigger}
          </MobileTrigger>
        </TooltipHint>
        <ResponsiveDrawerShell open={open} onOpenChange={setOpen} srLabel="Model">
          {content}
        </ResponsiveDrawerShell>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpenUnlessDisabled}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{triggerLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent
        data-t3-model-picker-popover=""
        aria-label="Model"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className="flex w-auto max-w-[calc(100vw-1rem)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)
            ?.querySelector<HTMLInputElement>("[data-t3-model-search]")
            ?.focus({ preventScroll: true });
        }}
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}

// oxlint-disable-next-line complexity/complexity -- one render function for search, rail, tabs and list states; splitting it is a large refactor.
export function ModelPickerContent(props: {
  catalog: ModelCatalog;
  providerId: string | undefined;
  model: string | undefined;
  /** The phone sheet: no search box or jump keys, taller rows, and a fixed height. */
  sheet: boolean;
  fanout?: ModelPickerFanoutProps;
  onSelect(providerId: string, model: string): void;
}) {
  const { catalog, sheet, fanout } = props;
  const coarsePointer = usePointerCoarse();
  const stars = useStarredModels();
  const { keys: favorites, toggle } = stars;
  const [query, setQuery] = useState("");
  const [multiMode, setMultiMode] = useState(false);
  // Null until the stars say which tab to start on, or the person presses one.
  const [chosenTab, setTab] = useState<Tab | null>(null);
  if (chosenTab === null && (stars.loaded || stars.failed))
    setTab(favorites.size > 0 ? "favorites" : (props.providerId ?? "favorites"));
  // A provider the picker does not offer, such as one just disabled in Settings, has no tab:
  // the selected provider's shows instead, or the first, until it is offered again.
  // Until the machine lists its providers, the chosen tab shows as loading.
  const tab =
    chosenTab && catalog.providers.length
      ? (["favorites", ...catalog.providers.map((provider) => provider.id)].find(
          (id) => id === chosenTab,
        ) ??
        catalog.providers.find((provider) => provider.id === props.providerId)?.id ??
        catalog.providers[0]!.id)
      : chosenTab;
  const listRef = useRef<HTMLDivElement>(null);
  const idPrefix = useId();
  const listId = `${idPrefix}-models`;
  const hintId = `${idPrefix}-hint`;
  const optionId = (index: number) => `${idPrefix}-model-${index}`;
  const searchRef = useRef<HTMLInputElement>(null);
  const isSearching = query.trim().length > 0;
  const activeKey = props.providerId && props.model ? starKey(props.providerId, props.model) : null;

  // The catalog changes as providers answer. Moving the highlight needs neither a new
  // catalog walk nor another search.
  const { providerId, onSelect } = props;
  const { allItems, height, pending, failed } = useMemo(
    () => pickerItems(catalog, providerId, favorites),
    [catalog, providerId, favorites],
  );
  // Fit the tallest tab so switching tabs never resizes the popup under the cursor, and never
  // shrink while it is open.
  const [minHeightUnits, setMinHeightUnits] = useState(height);
  if (height > minHeightUnits) setMinHeightUnits(height);

  const ranked = useMemo(() => {
    if (isSearching)
      return rankModelSearch(allItems, query, (item) => ({
        name: item.model.displayName,
        model: item.model.model,
        providerName: item.provider.displayName,
        isFavorite: item.isFavorite,
      }));
    if (tab === "favorites") return allItems.filter((item) => item.isFavorite);
    // Favorites lead inside a provider's tab, as in T3 Code.
    return allItems
      .filter((item) => item.provider.id === tab)
      .sort((a, b) => Number(b.isFavorite) - Number(a.isFavorite));
  }, [allItems, isSearching, query, tab]);
  // Rows and jump keys keep the order they first showed in, so what loads or changes later
  // never moves another model under them. Each tab and search has its own, until it closes.
  const view = isSearching ? `\u0000${query}` : (tab ?? "");
  const [views, setViews] = useState<Record<string, Shown>>({});
  const { keys: order, highlight } = views[view] ?? NOT_SHOWN;
  const late = ranked.filter((item) => !order.has(item.key));
  if (late.length) {
    // A tab opens on the current model, so Enter there changes nothing. One that does not list
    // it, like a search, opens on its first row.
    const opening = isSearching ? undefined : late.find((item) => item.key === activeKey);
    setViews({
      ...views,
      [view]: {
        keys: new Set([...order, ...late.map((item) => item.key)]),
        highlight: highlight ?? (opening ?? late[0]!).key,
      },
    });
  }
  const setHighlightedKey = useCallback(
    (key: string) =>
      setViews((current) => {
        const now = current[view] ?? NOT_SHOWN;
        // Every pointer move over a row lands here.
        return now.highlight === key ? current : { ...current, [view]: { ...now, highlight: key } };
      }),
    [view],
  );
  const visibleItems = useMemo(() => {
    const listed = new Map(ranked.map((item) => [item.key, item]));
    return [...order].flatMap((key) => listed.get(key) ?? []);
  }, [order, ranked]);
  const slots = [...order].slice(0, JUMP_KEY_COUNT);
  const highlightIndex = visibleItems.findIndex((item) => item.key === highlight);
  // The sheet's Tab stop: the chosen model, or the first row.
  const tabStopIndex = Math.max(
    0,
    visibleItems.findIndex((item) => item.key === activeKey),
  );

  // What the rows come from: every provider for a search, those of the starred models for
  // Favorites, or the tab's own.
  const isFavorites = !isSearching && tab === "favorites";
  const rowsMixProviders = isSearching || isFavorites;
  const starsOf = (provider: CatalogProvider) =>
    [...favorites].filter((key) => key.startsWith(starKey(provider.id, "")));
  const inView = (provider: CatalogProvider) =>
    isSearching || (isFavorites ? starsOf(provider).length > 0 : provider.id === tab);
  const waiting = pending.filter(inView);
  const count = visibleItems.length;
  // The selected provider's read also lists the machine's providers.
  const lister = catalog.providersKnown || !providerId ? undefined : catalog.catalogFor(providerId);
  const unlisted = lister?.status === "error";
  const starless = isFavorites && stars.loaded && !favorites.size;
  const loading =
    !unlisted &&
    (waiting.length > 0 ||
      (lister && (lister.status === "loading" || (!count && !starless))) ||
      (!isSearching && (tab === null || (isFavorites && !stars.loaded && !stars.failed))));
  // Favorites are known by key before their models load, so each not listed holds its own place.
  const placeholders = !loading
    ? 0
    : isFavorites && stars.loaded
      ? Math.max(
          count ? 0 : 1,
          (catalog.providers.length ? waiting.flatMap(starsOf) : [...favorites]).filter(
            (key) => !visibleItems.some((item) => item.key === key),
          ).length,
        )
      : count
        ? 2
        : 8;
  const broken = unlisted
    ? [providerId!]
    : loading || (isSearching && count)
      ? []
      : failed.filter(inView).map((provider) => provider.id);
  const brokenCatalog = broken[0] ? catalog.catalogFor(broken[0]) : undefined;
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${highlightIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [highlightIndex]);

  const select = useCallback(
    (item: PickerItem | undefined, options?: { shiftKey?: boolean }) => {
      if (!item || item.disabled) return;
      if (fanout && (options?.shiftKey || multiMode)) {
        fanout.toggleModel({
          providerId: item.provider.id,
          model: item.model.model,
          reasoningLevel: item.model.defaultReasoningEffort ?? "medium",
          label: modelLabel(item.provider.id, item.model.displayName),
        });
        return;
      }
      fanout?.clear();
      onSelect(item.provider.id, item.model.model);
    },
    [fanout, multiMode, onSelect],
  );

  // Capture gives the jump shortcuts priority over the composer underneath.
  const onJumpKey = useEffectEvent((event: KeyboardEvent) => {
    // The sheet shows no jump keys, and stays mounted while closed.
    if (sheet || event.repeat || event.altKey || event.shiftKey) return;
    if (!(isMacPlatform() ? event.metaKey : event.ctrlKey)) return;
    const key = slots[Number(event.key) - 1];
    const item = visibleItems.find((entry) => entry.key === key);
    if (!item) return;
    event.preventDefault();
    event.stopPropagation();
    select(item);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onJumpKey(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);

  const selectTab = (next: Tab) => {
    setTab(next);
    setQuery("");
    // Focusing the search on touch raises the keyboard on every provider tap.
    if (coarsePointer) return;
    requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  };

  const onSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Enter and arrows belong to an input method while it composes.
    if (isImeComposing(event)) return;
    if (isFavoriteShortcut(event)) {
      event.preventDefault();
      const item = visibleItems[highlightIndex];
      if (item) toggle(item.provider.id, item.model.model);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? highlightIndex + 1 : Math.max(highlightIndex, 0) - 1;
      if (count > 0) setHighlightedKey(visibleItems[(next + count) % count]!.key);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      select(visibleItems[highlightIndex], { shiftKey: event.shiftKey });
      return;
    }
    if (!isSearching && isRailKey(event, query.length === 0) && focusRail(event.currentTarget)) {
      event.preventDefault();
    }
  };

  return (
    <TooltipProvider delayDuration={0}>
      <div
        data-t3-model-picker=""
        className={cn(
          "relative flex flex-row overflow-hidden",
          // A fixed height, so switching tabs never resizes the sheet under the thumb.
          sheet ? "h-[min(28rem,70dvh)] w-full" : "max-h-[344px] w-screen max-w-[360px]",
        )}
        // Never taller than the popover's own cap, which would hide the last rows.
        style={
          sheet
            ? undefined
            : {
                minHeight: `min(${minHeightUnits * 4 + 1}px, var(--radix-popover-content-available-height, 100dvh))`,
              }
        }
      >
        {!isSearching && (catalog.providers.length > 0 || !catalog.providersKnown) ? (
          <ProviderRail
            providers={catalog.providers}
            known={catalog.providersKnown}
            loading={loading}
            sheet={sheet}
            tab={tab}
            onSelectTab={selectTab}
            onFocusSearch={() =>
              (
                searchRef.current ??
                listRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')
              )?.focus()
            }
          />
        ) : null}
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            // The sheet keeps its own background, as the effort sheet does.
            !sheet && "bg-muted/40",
            !isSearching && "border-l border-border",
          )}
        >
          {sheet ? null : (
            <div className="min-w-0 shrink-0 px-3 pt-3">
              <div className="relative border-b border-border pb-1">
                <Icon
                  name="Search"
                  aria-hidden
                  className="pointer-events-none absolute left-0 top-1 size-4 shrink-0 text-muted-foreground/55"
                />
                <input
                  ref={searchRef}
                  data-t3-model-search=""
                  type="text"
                  role="combobox"
                  aria-label="Search models"
                  aria-expanded="true"
                  aria-haspopup="listbox"
                  aria-autocomplete="list"
                  aria-controls={listId}
                  aria-activedescendant={
                    visibleItems[highlightIndex] ? optionId(highlightIndex) : undefined
                  }
                  aria-describedby={hintId}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Search models..."
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={onSearchKeyDown}
                  className="h-6 w-full bg-transparent ps-5 font-sans text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground"
                />
                <span id={hintId} className="sr-only">
                  Up and Down to move, Enter to choose, {isMacPlatform() ? "Command" : "Control"}+D
                  to add or remove a favorite.
                </span>
              </div>
            </div>
          )}
          {/* A native <select> cannot show provider lines, jump keys or stars; the search box drives this listbox through aria-activedescendant. */}
          <div
            ref={listRef}
            id={listId}
            // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- see the comment above.
            role="listbox"
            aria-label="Models"
            aria-busy={loading || undefined}
            className={cn(
              "min-h-0 overflow-y-auto overscroll-y-contain px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              sheet && "pb-3",
              count || placeholders ? "flex-1" : "h-0",
            )}
          >
            <div className="flex flex-col gap-1">
              {visibleItems.map((item, index) => (
                <ModelRow
                  key={item.key}
                  id={optionId(index)}
                  index={index}
                  item={item}
                  // Touch has no keyboard highlight to show; a press shows instead.
                  highlighted={!sheet && index === highlightIndex}
                  selected={
                    item.key === activeKey ||
                    Boolean(fanout?.isSelected(item.provider.id, item.model.model))
                  }
                  tabStop={index === tabStopIndex}
                  showProvider={rowsMixProviders}
                  large={sheet}
                  jumpLabel={
                    !sheet && slots.includes(item.key) ? jumpLabel(slots.indexOf(item.key)) : null
                  }
                  // A touch scroll moves the pointer too; following it would scroll the list.
                  onHighlight={sheet ? undefined : setHighlightedKey}
                  onSelect={select}
                  onToggleFavorite={toggle}
                />
              ))}
              {Array.from({ length: placeholders }, (_, index) => (
                <div
                  key={index}
                  aria-hidden
                  className={cn(
                    "flex shrink-0 flex-col justify-center gap-2 px-2",
                    sheet ? "h-11" : ["pointer-coarse:h-11", rowsMixProviders ? "h-11.5" : "h-8"],
                  )}
                >
                  <Skeleton className="h-3 w-2/5" />
                  {rowsMixProviders ? <Skeleton className="h-2 w-1/4" /> : null}
                </div>
              ))}
            </div>
          </div>
          {fanout ? (
            <FanoutPickerToolbar
              multiMode={multiMode}
              selectedCount={fanout.targets.length}
              sheet={sheet}
              onToggleMultiMode={() => setMultiMode((current) => !current)}
              onClear={() => {
                setMultiMode(false);
                fanout.clear();
              }}
            />
          ) : null}
          {loading ? <output className="sr-only">Loading models…</output> : null}
          {stars.notice ? (
            <Notice onRetry={stars.failed ? stars.refetch : undefined}>{stars.notice}</Notice>
          ) : null}
          {brokenCatalog?.status === "error" ? (
            <Notice onRetry={() => broken.forEach(catalog.retry)}>
              {rowsMixProviders && !unlisted
                ? `Couldn’t load models from ${broken.map((id) => catalog.describe(id)?.displayName).join(", ")}.`
                : brokenCatalog.message}
            </Notice>
          ) : null}
          {count || loading || broken.length || (isFavorites && !stars.loaded) ? null : (
            <div className="flex flex-col gap-1 p-2 text-center text-sm text-muted-foreground">
              <p>{isFavorites ? "No favorites yet" : "No models found"}</p>
              {isFavorites ? (
                <p className="text-xs leading-snug">
                  {sheet
                    ? "Tap the star on a model to pin it here."
                    : `Press ${isMacPlatform() ? "⌘" : "Ctrl+"}D on a model, or click its star, to pin it here.`}
                </p>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
}

/** Why the rows are incomplete, or a star was not saved. */
function Notice(props: { children: ReactNode; onRetry?(): void }) {
  return (
    <output className="block shrink-0 border-t border-border px-3 py-2 text-xs leading-snug text-muted-foreground">
      <span className="line-clamp-3">{props.children}</span>
      {props.onRetry ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          onClick={props.onRetry}
          className="mt-1 h-auto p-0 text-foreground underline-offset-2 max-md:size-11 pointer-coarse:size-11"
        >
          Retry
        </Button>
      ) : null}
    </output>
  );
}

interface ModelRowProps {
  id: string;
  index: number;
  item: PickerItem;
  highlighted: boolean;
  selected: boolean;
  showProvider: boolean;
  /** A touch-sized row, for the phone sheet. */
  large: boolean;
  /** The sheet's one Tab stop in the list; arrow keys move between rows from there. */
  tabStop: boolean;
  jumpLabel: string | null;
  onHighlight?(key: string): void;
  onSelect(item: PickerItem, options?: { shiftKey?: boolean }): void;
  onToggleFavorite(providerId: string, model: string): void;
}

function modelRowClass({ large, selected, highlighted, item: { disabled } }: ModelRowProps) {
  return cn(
    "group relative flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-sm",
    large
      ? "min-h-11 outline-none focus-visible:ring-1 focus-visible:ring-ring"
      : // A touch screen's popover rows fit the star's 44px target.
        "min-h-7 pointer-fine:py-1 pointer-coarse:min-h-11",
    selected && "bg-foreground/[0.06] text-foreground",
    highlighted && "bg-foreground/[0.09] text-accent-foreground",
    disabled && "cursor-not-allowed opacity-50",
  );
}

const ModelRow = memo(function ModelRow(props: ModelRowProps) {
  const { item, onHighlight } = props;
  const toggleFavorite = () => props.onToggleFavorite(item.provider.id, item.model.model);
  const label = modelLabel(item.provider.id, item.model.displayName);
  const favoriteLabel = item.isFavorite ? "Remove from favorites" : "Add to favorites";
  return (
    // The search box keeps focus and owns the keys through aria-activedescendant.
    <div
      id={props.id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a native <option> cannot hold the star and jump key.
      role="option"
      // Without the search box, the sheet's rows take focus themselves.
      tabIndex={props.large && props.tabStop ? 0 : -1}
      aria-selected={props.selected}
      aria-disabled={item.disabled || undefined}
      data-index={props.index}
      data-highlighted={props.highlighted ? "" : undefined}
      onPointerMove={onHighlight && (() => onHighlight(item.key))}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => props.onSelect(item, { shiftKey: event.shiftKey })}
      onKeyDown={(event) => {
        // Reached in the sheet, or if an assistive tool focuses the option itself.
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const sibling =
            event.key === "ArrowDown"
              ? event.currentTarget.nextElementSibling
              : event.currentTarget.previousElementSibling;
          if (sibling instanceof HTMLElement) {
            event.preventDefault();
            sibling.focus();
          }
          return;
        }
        if (!isNonImeKey(event, "Enter") && event.key !== " ") return;
        event.preventDefault();
        props.onSelect(item, { shiftKey: event.shiftKey });
      }}
      className={modelRowClass(props)}
    >
      <div className="min-w-0 flex-1 text-left">
        <div className="min-w-0 truncate font-normal leading-snug">{label}</div>
        {props.showProvider ? (
          <div className="mt-1 flex items-center gap-1">
            <ProviderIcon
              providerKind="agent"
              provider={item.provider}
              className="size-3 shrink-0"
              aria-hidden
            />
            <span className="truncate text-xs font-normal leading-snug text-muted-foreground/70">
              {item.provider.displayName}
            </span>
          </div>
        ) : null}
        {item.isFavorite ? <span className="sr-only">, favorite</span> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {props.jumpLabel ? (
          <kbd
            aria-hidden
            className="pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center rounded bg-foreground/[0.07] px-1 font-sans text-xs font-medium text-muted-foreground"
          >
            {props.jumpLabel}
          </kbd>
        ) : null}
        <TooltipHint
          // The drawer covers the row, so it names the model the action is for.
          label={label}
          tooltip={favoriteLabel}
          actions={[
            {
              key: "favorite",
              label: favoriteLabel,
              icon: "Star",
              onSelect: toggleFavorite,
            },
          ]}
        >
          {/* Pointer shortcut; keyboard users favorite the highlighted model with Mod+D. */}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            tone="muted"
            tabIndex={-1}
            aria-hidden
            data-t3-favorite-toggle={item.isFavorite ? "on" : "off"}
            onClick={(event) => {
              event.stopPropagation();
              toggleFavorite();
            }}
            className="max-md:size-11 pointer-coarse:size-11"
          >
            <Icon
              name="Star"
              className={cn(
                "size-3",
                item.isFavorite
                  ? "fill-current text-warning"
                  : "opacity-0 group-hover:opacity-100 group-data-[highlighted]:opacity-100 [@media(pointer:coarse)]:opacity-100",
              )}
            />
          </Button>
        </TooltipHint>
        {/* Last, and always reserved, so stars and the check keep fixed columns. */}
        <Icon name="Check" aria-hidden className={cn("size-3.5", !props.selected && "invisible")} />
      </div>
    </div>
  );
});

function ProviderRail(props: {
  providers: readonly CatalogProvider[];
  /** Whether `providers` is the machine's current list. The last one is dimmed until then. */
  known: boolean;
  loading: boolean;
  sheet: boolean;
  tab: Tab | null;
  onSelectTab(tab: Tab): void;
  onFocusSearch(): void;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const selected = [
      ...(contentRef.current?.querySelectorAll<HTMLElement>("[data-t3-rail-tab]") ?? []),
    ].find((element) => element.dataset.t3RailTab === props.tab);
    setIndicatorTop(selected ? selected.offsetTop + selected.offsetHeight / 2 - 10 : null);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- providers re-measure the rail when its tabs change.
  }, [props.providers, props.tab]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      props.onFocusSearch();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = [
      ...(contentRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []),
    ];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length];
    next?.focus();
  };

  return (
    <div
      data-t3-model-picker-rail=""
      // The sheet's 52px rail gives each provider a 44px touch target.
      className={cn("shrink-0 overflow-hidden", props.sheet ? "w-13" : "w-11 bg-muted/30")}
    >
      <div className="h-full overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div ref={contentRef} className="relative flex min-h-full flex-col gap-1 p-1">
          {indicatorTop !== null ? (
            <div
              aria-hidden
              // Moves by transform, which the compositor animates without a layout per frame.
              className={cn(
                "pointer-events-none absolute right-1 top-0 z-10 h-5 w-[3px] rounded-full transition-transform duration-200 ease-out motion-reduce:transition-none",
                props.sheet ? "bg-primary" : "bg-foreground",
              )}
              style={{ transform: `translateY(${indicatorTop}px)` }}
            />
          ) : null}
          <RailButton
            tab="favorites"
            label="Favorites"
            selected={props.tab === "favorites"}
            onSelect={props.onSelectTab}
            onKeyDown={onKeyDown}
          >
            <Icon name="Star" aria-hidden className="size-5 shrink-0 fill-current" />
          </RailButton>
          <div className="border-b border-border" aria-hidden />
          {props.providers.map((provider) => (
            <RailButton
              key={provider.id}
              tab={provider.id}
              label={
                provider.available ? provider.displayName : `${provider.displayName}: Not ready.`
              }
              selected={props.tab === provider.id}
              disabled={!provider.available}
              stale={!props.known}
              onSelect={props.onSelectTab}
              onKeyDown={onKeyDown}
            >
              <ProviderIcon
                providerKind="agent"
                provider={provider}
                className="size-5"
                aria-hidden
              />
            </RailButton>
          ))}
          {props.loading && !props.providers.length
            ? [0, 1, 2].map((index) => <Skeleton key={index} className="aspect-square w-full" />)
            : null}
        </div>
      </div>
    </div>
  );
}

function RailButton(props: {
  tab: Tab;
  label: string;
  selected: boolean;
  disabled?: boolean;
  stale?: boolean;
  onSelect(tab: Tab): void;
  onKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void;
  children: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={props.label}
      aria-pressed={props.selected}
      disabled={props.disabled}
      // Focusable, so the arrow keys keep their place while the list is read again.
      aria-disabled={props.stale || undefined}
      onClick={() => props.stale || props.onSelect(props.tab)}
      onKeyDown={props.onKeyDown}
      className={cn(
        "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none",
        (props.disabled || props.stale) && "cursor-not-allowed opacity-50 hover:bg-transparent",
      )}
    >
      {props.children}
    </button>
  );
  return (
    <div className="relative w-full" data-t3-rail-tab={props.tab}>
      <TooltipHint label={props.label} side="left" sideOffset={8}>
        {props.disabled ? <span className="relative block w-full">{button}</span> : button}
      </TooltipHint>
    </div>
  );
}
