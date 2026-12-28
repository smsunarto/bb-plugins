/**
 * The banner on a Captain's thread: what needs the user, what is running, and what is news, as
 * lists you answer on. One row opens at a time, in place. A change that passed everything ships
 * from its row; anything else opens first. On a phone the lists stay closed behind one line until
 * one is tapped.
 */
import {
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePrefersReducedMotion } from "@bb-plugins/ui/hooks/use-media-query";
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@bb-plugins/ui/tabs";
import { cn } from "@bb-plugins/ui/utils";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefCallback,
} from "react";
import {
  age,
  deliveryLabel,
  groupQueue,
  isNote,
  isSending,
  needsUser,
  type AskItem,
  type BlockedItem,
  type HealthItem,
  type prepareQueue,
  type QueueItem,
} from "../contract/queue.ts";
import { type CaptainTaskItem, isAtMerge } from "../contract/rpc.ts";
import { SHIP_ANSWER, type ShipHold } from "../contract/ship.ts";
import { useFormPollOwner, useSplitLayoutReader } from "./banner-actions.tsx";
import {
  BANNER_CONTROL,
  BannerButton,
  DismissButton,
  DismissRefusalBar,
  FOOT_BAR,
  StillSkeleton,
  useDismiss,
  type Press,
  type ItemRead,
} from "./banner-dismiss.tsx";
import { useSeeNote } from "./banner-notes.tsx";
import { createKeyedStore } from "./collapsed-storage.ts";
import { Fact, ROW_EDGE, ROW_END, ROW_GRID, RowLine } from "./banner-row.tsx";
import { isStepsAsk } from "./banner-steps.tsx";
import { BANNER_PRIMARY, FOCUS_OUTLINE, SMALL_BOX, TOUCH_ROW } from "./banner-tokens.ts";
import {
  bannerIcon,
  bannerKind,
  bannerTitle,
  hasBlocker,
  itemActions,
  keepFocusIn,
  useItemCommands,
  useShipHold,
  type BannerKind,
} from "./item-controls.tsx";
import { OpenItem, OpenMeta, useItemUi, type OpenItemProps } from "./open-item.tsx";
import { OVERVIEW_TAB } from "./overview-default.ts";
import { plural, useCaptainMutation } from "./rpc-hooks.ts";
import { isShipAsk } from "./ship-ask.tsx";
import { revealSnoozed } from "./snooze.tsx";
import { RunningRow } from "./task-status.tsx";
import { isStopped } from "./stopped.tsx";

/** A read that failed: what is missing, why, and how to read it again. */
export type ReadProblem = { text: string; reason: string; retry: () => void; retrying: boolean };

export type BannerListProps = {
  captainId: string;
  prepared: ReturnType<typeof prepareQueue>;
  /** The active tasks, or undefined until their first read. */
  tasks: readonly CaptainTaskItem[] | undefined;
  problems: readonly ReadProblem[];
  /** Whether what fills each list has been read in full, so an empty one is empty. */
  known: Record<TabId, boolean>;
  refetch: (read: ItemRead) => void;
  snoozed: number;
  now: number;
};

/** How long a refusal stays: long enough to read, and past the refresh that shows the new facts. */
const BRIEFLY_MS = 10_000;
/** A click this soon after rows moved was aimed at the row that stood there before. */
const SETTLE_MS = 500;
/** About a finger's width: two presses this near each other are aimed at one place. */
const FINGER_PX = 44;
const keyOf = ({ key }: QueueItem) => key;
const NOTHING: ReadonlySet<string> = new Set();
const NO_STOPS: ReadonlyMap<string, string> = new Map();

/** A value that goes back to `rest` after a while. */
function useBriefly<T>(rest: T): [T, (value: T) => void] {
  const [value, setValue] = useState(rest);
  useEffect(() => {
    if (Object.is(value, rest)) return;
    const timer = setTimeout(() => setValue(rest), BRIEFLY_MS);
    return () => clearTimeout(timer);
  }, [value, rest]);
  return [value, setValue];
}

/** Which row is open, kept across a remount of the pane. */
type Chosen = [string | null, (key: string | null) => void];
function useSelectedKey(captainId: string): Chosen {
  const storageKey = `captain.banner.selected.${captainId}`;
  const [selected, setSelected] = useState(() => {
    try {
      return window.sessionStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const select = useCallback(
    (key: string | null) => {
      setSelected(key);
      try {
        if (key === null) window.sessionStorage.removeItem(storageKey);
        else window.sessionStorage.setItem(storageKey, key);
      } catch {
        // Storage off or full: the row stays open as long as this pane.
      }
    },
    [storageKey],
  );
  return [selected, select];
}

/** Focus goes to `home` when a part of the banner that holds it leaves the page. */
function useFocusReturn(home: HTMLElement | null): RefCallback<HTMLElement> {
  const lost = useRef(false);
  useLayoutEffect(() => {
    if (!lost.current) return;
    lost.current = false;
    // Something else may have taken focus already.
    if (document.activeElement === document.body) home?.focus({ preventScroll: true });
  });
  return useCallback(
    (node: HTMLElement | null) =>
      node
        ? () => {
            if (node.contains(document.activeElement)) lost.current = true;
          }
        : undefined,
    [],
  );
}

/** Focus goes from an item that is leaving to the first of `keys` that opens, or to the banner. */
function useFocusMove(root: HTMLElement | null): (keys: readonly string[]) => void {
  const targets = useRef<readonly string[]>([]);
  useLayoutEffect(() => {
    if (targets.current.length === 0) return;
    const rows = [...(root?.querySelectorAll<HTMLElement>("[data-captain-item]") ?? [])];
    for (const key of targets.current) {
      const row = rows.find((each) => each.dataset["captainItem"] === key);
      // An item whose answer is being sent has no title to press.
      const title = row?.querySelector<HTMLElement>("[data-captain-toggle]");
      if (!title) continue;
      title.focus();
      break;
    }
    targets.current = [];
  });
  return useCallback(
    (keys) => {
      if (!root?.contains(document.activeElement)) return;
      root.focus();
      targets.current = keys;
    },
    [root],
  );
}

/** Fades the edge of a list that has more past it. */
function fadeEdges(viewport: HTMLElement | null) {
  const content = viewport?.firstElementChild;
  if (!viewport || !content || typeof ResizeObserver === "undefined") return;
  const sync = () => {
    const { scrollHeight, clientHeight, scrollTop } = viewport;
    const above = Math.min(16, scrollTop);
    const below = Math.min(16, Math.max(0, scrollHeight - clientHeight - scrollTop));
    viewport.style.maskImage =
      above > 1 || below > 1
        ? `linear-gradient(transparent, black ${above}px, black calc(100% - ${below}px), transparent)`
        : "";
  };
  viewport.addEventListener("scroll", sync, { passive: true });
  const sizes = new ResizeObserver(sync);
  sizes.observe(viewport);
  sizes.observe(content);
  return () => {
    sizes.disconnect();
    viewport.removeEventListener("scroll", sync);
  };
}

type TabId = "needs" | "running" | "updates";
const TAB_LABEL: Record<TabId, string> = {
  needs: "Needs you",
  running: "Running",
  updates: "Updates",
};

/** The queue as the banner's lists, with answers the server holds but the read does not show yet. */
function useLists({ captainId, prepared, tasks, refetch }: BannerListProps) {
  const [recorded, setRecorded] = useState<ReadonlyMap<string, string>>(() => new Map());
  const dismissal = useDismiss(captainId, prepared.items, { labelOf: bannerTitle, refetch });
  const { shown } = dismissal;
  const { needs, updates } = useMemo(() => {
    const items = shown.map((item) =>
      item.kind === "ask" && item.answer === null && recorded.has(item.id)
        ? { ...item, answer: recorded.get(item.id)! }
        : item,
    );
    return {
      needs: groupQueue(items.filter(needsUser)),
      updates: items.filter((item) => !needsUser(item)),
    };
  }, [shown, recorded]);
  const running = useMemo(() => {
    const asked = new Set(
      needs.flatMap((item) => (item.kind === "ask" && isShipAsk(item) ? [item.task] : [])),
    );
    // A task that only waits to ship shows once, as its question.
    return (tasks ?? []).filter((task) => !(isAtMerge(task) && asked.has(task.key)));
  }, [needs, tasks]);
  const onAnswered = useCallback(
    (askId: string, answer: string) => setRecorded((prev) => new Map(prev).set(askId, answer)),
    [],
  );
  return { needs, updates, running, dismissal, recorded, onAnswered };
}

/** Ships changes on one click: the server reads each again and leaves out any that no longer pass. */
function useOneClickShip(
  captainId: string,
  root: HTMLElement | null,
  onAnswered: (askId: string, answer: string) => void,
  onFailed: (message: string) => void,
) {
  const { mutate } = useCaptainMutation("shipReady");
  const [shipping, setShipping] = useState(NOTHING);
  /** Why the server left one out, until its refreshed facts say so themselves. */
  const [stops, setStops] = useBriefly(NO_STOPS);
  const [said, say] = useState("");
  const ship = async (askIds: readonly string[]) => {
    keepFocusIn(root);
    setShipping((cur) => new Set([...cur, ...askIds]));
    try {
      const { results } = await mutate({ captainId, askIds: [...askIds] });
      const stopped = results.filter(({ state }) => state === "stopped");
      for (const { askId, state } of results)
        if (state !== "stopped") onAnswered(askId, SHIP_ANSWER);
      setStops(new Map(stopped.map(({ askId, reason }) => [askId, reason ?? "Not shipped"])));
      const sent = results.length - stopped.length;
      say(
        [
          sent > 0 ? `${plural(sent, "change")} sent to ship` : "",
          stopped.length > 0 ? `${plural(stopped.length, "change")} not shipped` : "",
        ]
          .filter(Boolean)
          .join(", "),
      );
    } catch (error) {
      onFailed(`Couldn’t ship: ${(error as Error).message}`);
    } finally {
      const done = new Set(askIds);
      setShipping((cur) => new Set([...cur].filter((id) => !done.has(id))));
    }
  };
  return { ship, shipping, stops, said };
}

const FRAME = cn(
  // A size container, so rows fold by the banner's width (`@2xl`), not the window's.
  "@container flex min-w-0 flex-col text-xs text-foreground",
  // workaround:captain/composer-banner-clip
  // bb's `chrome: "card"` owns the frame and its edge but does not clip what is inside it.
  "overflow-hidden rounded-lg",
  FOCUS_OUTLINE,
  // bb's thread window is a size container, so `100cqh` is its height: leave room for bb's
  // composer at its tallest, as while you type, and on a phone for its header.
  "max-h-[min(34rem,var(--room))] [--room:max(8.625rem,100cqh_-_11.125rem)] max-md:[--room:max(8.25rem,100cqh_-_15.5rem)]",
);

/**
 * The list each Captain has open on a phone, for as long as bb stays loaded: it outlasts a visit to
 * another thread, and bb opened again starts closed.
 */
export const phoneLists = createKeyedStore<TabId | null>(null);

/**
 * The list on show, or undefined for none. On a phone it is the one the user tapped open, and
 * nothing else opens, switches or replaces it: it closes with a tap, or with its last item. On a
 * wider screen it is the one the user picked, else Updates while one is open there (`reading`),
 * else the first that has anything in it.
 */
function useTab(
  captainId: string,
  lists: Record<TabId, readonly unknown[]>,
  { phone, reading, known }: { phone: boolean; reading: boolean; known: BannerListProps["known"] },
) {
  const tabs = (["needs", "running", "updates"] as const).filter((id) => lists[id].length > 0);
  const [picked, pick] = useState<TabId | null>(null);
  /** How often the user chose a list; one also comes forward on its own. */
  const [picks, setPicks] = useState(0);
  const tapped = phoneLists.use(captainId);
  const open = tapped !== null && tabs.includes(tapped) ? tapped : undefined;
  const onPick = (id: TabId) => {
    if (phone) phoneLists.set(captainId, id === open ? null : id);
    else pick(id);
    setPicks((n) => n + 1);
  };
  // Forgotten once it is empty, so the next thing to arrive does not open it. One that is only
  // unread, or whose read failed, may still have what it had.
  const emptied = phone && tapped !== null && open === undefined && known[tapped];
  useLayoutEffect(() => {
    if (emptied) phoneLists.set(captainId, null);
  }, [emptied, captainId]);
  // The first thing to need the user brings its list forward, unless something is being read.
  const waiting = lists.needs.length > 0;
  const [waited, setWaited] = useState(waiting);
  if (waited !== waiting) {
    setWaited(waiting);
    if (waiting) pick(picked === "running" ? "needs" : null);
  }
  const wanted = picked ?? (reading ? "updates" : null);
  const shown = wanted !== null && tabs.includes(wanted) ? wanted : tabs[0];
  return { tabs, tab: phone ? open : shown, picks, onPick };
}

/** bb's own motion for a card above the composer that opens: its `AnimatedBody`. */
const SLIDE_MS = 200;
const SLIDE =
  "grid min-h-0 min-w-0 transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none";

/**
 * The list to draw: a closed one stays until it has slid shut, and then its rows leave the page.
 * One that closed because it is empty has nothing to slide, and nothing does off the phone or with
 * reduced motion.
 */
function useSlidingShut(
  tab: TabId | undefined,
  tabs: readonly TabId[],
  phone: boolean,
): TabId | undefined {
  const still = usePrefersReducedMotion() || !phone;
  const [last, setLast] = useState(still ? undefined : tab);
  const sliding = last !== undefined && tabs.includes(last) ? last : undefined;
  const kept = still ? undefined : (tab ?? sliding);
  if (last !== kept) setLast(kept);
  useEffect(() => {
    if (tab !== undefined || last === undefined) return;
    const timer = setTimeout(() => setLast(undefined), SLIDE_MS);
    return () => clearTimeout(timer);
  }, [tab, last]);
  return tab ?? kept;
}

/** The items on show: none in Running, so a list that takes its place by itself counts as moved. */
const itemsOf = (
  tab: TabId | undefined,
  { needs, updates }: Record<"needs" | "updates", QueueItem[]>,
) => (tab === "needs" ? needs : tab === "updates" ? updates : []);

const holds = (items: readonly QueueItem[], key: string | null) =>
  items.some((item) => item.key === key);

/** Which ship questions one click may ship, as their rows report it. */
function useReady() {
  const [ready, setReady] = useState(NOTHING);
  const onReady = useCallback((askId: string, isReady: boolean) => {
    setReady((cur) => {
      if (cur.has(askId) === isReady) return cur;
      const next = new Set(cur);
      if (isReady) next.add(askId);
      else next.delete(askId);
      return next;
    });
  }, []);
  return { ready, onReady };
}

/** Runs what a press asks for, unless the user did not mean it for that row. */
type Settled = (press: Press, run: () => void) => void;
/**
 * Two presses are not meant for the row they land on: the second of a double click, and one just
 * after the row slid under the pointer. A press from the keyboard is always meant.
 */
function useSettled(picks: number, items: readonly QueueItem[]): Settled {
  const layoutKey = items.map(({ key }) => key).join(" ");
  const movedAt = useRef(Number.NEGATIVE_INFINITY);
  const seen = useRef({ picks, layoutKey });
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = { picks, layoutKey };
    // A list the user chose is what they press in, and rows added at the end move nothing.
    if (before.picks === picks && !`${layoutKey} `.startsWith(`${before.layoutKey} `))
      movedAt.current = performance.now();
  }, [picks, layoutKey]);
  return useCallback(({ detail }, run) => {
    if (detail === 0 || (detail === 1 && performance.now() - movedAt.current >= SETTLE_MS)) run();
  }, []);
}

/**
 * Opening or closing a row slides the list, so the second press of a double tap lands on whatever
 * has come under the finger: same place, moments later. That one is dropped. A press meant for
 * another control lands somewhere else, and one from the keyboard is always meant.
 */
function useDropSecondPress() {
  const toggled = useRef({ x: 0, y: 0, at: Number.NEGATIVE_INFINITY });
  return useCallback((event: MouseEvent) => {
    const { detail, clientX: x, clientY: y, timeStamp: at } = event;
    if (detail === 0) return;
    const last = toggled.current;
    if (at - last.at < SETTLE_MS && Math.hypot(x - last.x, y - last.y) < FINGER_PX) {
      event.preventDefault();
      event.stopPropagation();
    } else if (
      (event.target as Element).closest("button[data-captain-toggle], [data-captain-opens]")
    ) {
      toggled.current = { x, y, at };
    }
  }, []);
}

/**
 * The row that is open. A lone item that has to be read opens by itself, and stays open when
 * others join it; a change that passed stays one row. `auto` is the lone one, which cannot close.
 */
function useOpenRow(
  captainId: string,
  needs: readonly QueueItem[],
  { shown, phone }: { shown: boolean; phone: boolean },
  chosen: Chosen,
) {
  const [selected, select] = chosen;
  // A phone's list is closed until it is tapped, and what it does not show it does not check.
  const lone = needs.length === 1 && (shown || !phone) ? needs[0] : undefined;
  const { hold } = useShipHold(captainId, lone);
  let auto: string | null = null;
  if (shown && lone !== undefined && !isSending(lone)) {
    const ship = lone.kind === "ask" && isShipAsk(lone);
    // Reading a review again must not close what the last read opened.
    const read = !ship || hold || (hold === undefined && selected === lone.key);
    if (read) auto = lone.key;
  }
  useLayoutEffect(() => {
    if (auto !== null) select(auto);
  }, [auto, select]);
  return { open: auto ?? selected, auto };
}

export function BannerList(props: BannerListProps) {
  const { captainId, tasks, problems, known, snoozed, now } = props;
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const lists = useLists(props);
  const { needs, updates, running, dismissal, recorded, onAnswered } = lists;
  // A closed row's own button can open a crew thread's form too.
  useFormPollOwner();
  const [notice, setNotice] = useBriefly<string | null>(null);
  const oneClick = useOneClickShip(captainId, root, onAnswered, setNotice);
  const chosen = useSelectedKey(captainId);
  const [selected, select] = chosen;
  const phone = useIsCompactViewport();
  const { tabs, tab, picks, onPick } = useTab(captainId, lists, {
    phone,
    reading: holds(updates, selected),
    known,
  });
  const drawn = useSlidingShut(tab, tabs, phone);
  const { ready, onReady } = useReady();
  const see = useSeeNote(captainId);
  const focusReturnRef = useFocusReturn(root);
  const { open, auto } = useOpenRow(captainId, needs, { shown: drawn === "needs", phone }, chosen);
  const items = itemsOf(drawn, lists);
  const onShow = itemsOf(tab, lists);
  const state = useItemUi(open, setNotice, !phone || holds(onShow, open));
  // Of the list on show: the end of its slide moves nothing under the finger.
  const settled = useSettled(picks, onShow);
  const moveFocus = useFocusMove(root);
  const dropSecondPress = useDropSecondPress();

  const taskUrlOf = (key: string) => tasks?.find((task) => task.key === key)?.taskUrl;
  const sentState = (item: QueueItem) => {
    if (item.kind !== "ask") return null;
    if (recorded.has(item.id)) return "sent";
    return isSending(item) || oneClick.shipping.has(item.id) ? "sending" : null;
  };
  const row = (item: QueueItem, index: number) => {
    const sent = sentState(item);
    return (
      <Row
        key={item.key}
        {...{ captainId, item, now, root, state, taskUrlOf, onAnswered, onReady, focusReturnRef }}
        first={index === 0}
        open={open === item.key && sent === null}
        closable={item.key !== auto}
        sent={sent}
        stop={item.kind === "ask" ? oneClick.stops.get(item.id) : undefined}
        onToggle={() => {
          if (open !== item.key) see(item);
          select(open === item.key ? null : item.key);
        }}
        onShip={(askId, press) => settled(press, () => void oneClick.ship([askId]))}
        onHurry={settled}
        onNotice={setNotice}
        onSeen={see}
        onDismiss={(each, press) => {
          const run = () => {
            // A note folded into this row leaves the row where it is.
            if (each.key !== item.key) keepFocusIn(root);
            else
              moveFocus([...items.slice(index + 1), ...items.slice(0, index).reverse()].map(keyOf));
            void dismissal.dismiss(each);
          };
          // Losing one update too many costs nothing, so they clear as fast as they are pressed.
          if (press !== undefined && needsUser(each)) settled(press, run);
          else run();
        }}
      />
    );
  };
  const frame = {
    ref: setRoot,
    tabIndex: -1,
    "data-bb-plugin": "captain",
    "data-bb-plugin-scope-captain": "",
  };
  const strips = (
    <>
      <ProblemStrip problems={problems} alone={tabs.length === 0} stripRef={focusReturnRef} />
      <DismissRefusalBar refused={dismissal.refused} />
      {notice === null ? null : <Notice>{notice}</Notice>}
    </>
  );
  if (tabs.length === 0) {
    return (
      // The same element as with items, so focus on the banner outlasts its last one.
      <section {...frame} data-captain-empty={captainId} className={cn(FRAME, "empty:hidden")}>
        {problems.length === 0 && tasks !== undefined ? (
          <AllClear snoozed={<SnoozedChip captainId={captainId} count={snoozed} />} />
        ) : null}
        {strips}
      </section>
    );
  }
  const shipIds = [...ready].filter((id) => !oneClick.shipping.has(id));
  const unsent = needs.filter((item) => !isSending(item));
  const counts: Record<TabId, number> = {
    needs: unsent.length,
    // Crew the user stopped is listed last, and is not running.
    running: running.filter((task) => !isStopped(task)).length,
    updates: updates.length,
  };
  const extras = (
    <>
      <SnoozedChip
        captainId={captainId}
        count={snoozed}
        // It makes room for what is done with the whole list.
        className={cn({
          "@max-lg:hidden": shipIds.length > 1,
          "max-md:@max-lg:hidden": oneClick.shipping.size > 1,
        })}
      />
      <OverviewIcon className="@max-lg:hidden" />
    </>
  );
  const head = {
    tabs,
    counts,
    tab,
    onPick,
    extras,
    action:
      tab === "needs" ? (
        <ShipReadyButton
          ready={shipIds.length}
          shipping={oneClick.shipping.size}
          late={phone}
          onShip={(press) => settled(press, () => void oneClick.ship(shipIds))}
        />
      ) : null,
  };
  const rows =
    drawn === "running" ? (
      <Rows
        count={running.length}
        opened={false}
        className="flex flex-col @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_auto]"
      >
        {running.map((task, index) => (
          <RunningRow key={task.key} task={task} divider={index > 0} rowRef={focusReturnRef} />
        ))}
      </Rows>
    ) : (
      <Rows key={drawn} count={items.length} opened={holds(items, open)}>
        {items.map(row)}
      </Rows>
    );
  return (
    <section
      {...frame}
      aria-label={`Captain: ${tabs.map((id) => `${counts[id]} ${TAB_LABEL[id].toLowerCase()}`).join(", ")}`}
      data-testid="captain-needs-you"
      data-captain-review={captainId}
      className={FRAME}
      onClickCapture={dropSecondPress}
    >
      {phone ? (
        <PhoneLists {...head} drawn={drawn} next={unsent[0]}>
          {rows}
        </PhoneLists>
      ) : (
        <WideLists {...head}>{rows}</WideLists>
      )}
      {strips}
      <output className="sr-only">{oneClick.said}</output>
    </section>
  );
}

function ListTabs(props: { tabs: readonly TabId[]; counts: Record<TabId, number> }) {
  const { tabs, counts } = props;
  return (
    <TabsList className="h-auto min-w-0 gap-0.5 rounded-none bg-transparent p-0">
      {tabs.map((id) => (
        <TabsTrigger
          key={id}
          value={id}
          className="group/tab h-6 min-w-0 flex-none shrink px-2 text-xs @max-lg:gap-1 @max-lg:px-1.5 data-[state=active]:bg-(--surface-selected) data-[state=active]:shadow-none pointer-coarse:h-8"
        >
          <span className="min-w-0 truncate">{TAB_LABEL[id]}</span>
          {counts[id] > 0 ? (
            // On the narrowest phones the words come first; the tab's name keeps its count.
            <span className="shrink-0 font-normal text-muted-foreground tabular-nums @max-[19.5rem]:group-data-[state=inactive]/tab:sr-only">
              {counts[id]}
            </span>
          ) : null}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

/** The lists by name, over the rows of the one on show. */
type ListsProps = {
  tabs: readonly TabId[];
  counts: Record<TabId, number>;
  /** The list on show. */
  tab: TabId | undefined;
  onPick: (id: TabId) => void;
  /** What can be done with the whole list on show. */
  action: ReactNode;
  extras: ReactNode;
  children: ReactNode;
};

function WideLists({ tabs, counts, tab, onPick, action, extras, children }: ListsProps) {
  return (
    <Tabs
      value={tab}
      onValueChange={(next) => onPick(next as TabId)}
      className="flex min-h-0 min-w-0 flex-col"
    >
      <div className="flex h-9 min-w-0 shrink-0 items-center justify-between gap-1.5 px-1.5 pointer-coarse:h-11">
        <ListTabs tabs={tabs} counts={counts} />
        <div className="flex shrink-0 items-center gap-0.5">
          {action}
          {extras}
        </div>
      </div>
      <TabsContent
        value={tab ?? ""}
        className={cn(surface.divider, "mt-0 flex min-h-0 min-w-0 flex-col bg-popover")}
      >
        {children}
      </TabsContent>
    </Tabs>
  );
}

/**
 * On a phone the lists are one line until one is tapped. Their names are buttons that open and
 * close, as in bb's own one-line banner, and they share the whole line, so all of it can be
 * tapped. While Needs you is not open, its button also says what waits, where there is room.
 */
function PhoneLists(
  props: ListsProps & {
    /** The list whose rows are drawn: the one on show, or the one sliding shut. */
    drawn: TabId | undefined;
    /** The first item that needs the user. */
    next: QueueItem | undefined;
  },
) {
  const { tabs, counts, tab, onPick, action, extras, drawn, next, children } = props;
  const body = useId();
  const widest = tabs.includes("needs") ? "needs" : tabs.at(-1);
  return (
    <div className="flex min-h-0 min-w-0 flex-col">
      <div data-captain-line="" className="flex h-11 min-w-0 shrink-0 items-center gap-0.5 px-1.5">
        {tabs.map((id) => (
          <button
            key={id}
            type="button"
            aria-expanded={tab === id}
            aria-controls={body}
            // It moves away from the finger as its list opens, and a row takes its place.
            data-captain-opens={tab === id ? undefined : ""}
            className={cn(
              FOCUS_OUTLINE,
              "flex h-11 items-center text-start text-xs transition-colors hover:text-foreground motion-reduce:transition-none",
              "touch-manipulation select-none [-webkit-touch-callout:none]",
              // Needs you gives up its title, then the others their counts, and never its own name.
              id === "needs" ? "min-w-min" : "min-w-11",
              id === widest && "flex-1",
              id === "needs" || tab === id ? "text-foreground" : "text-muted-foreground",
            )}
            onClick={() => onPick(id)}
          >
            <span
              className={cn(
                // Where the count does not fit it wraps out of sight, and is still read out.
                "flex h-8 flex-wrap content-start gap-x-1 overflow-hidden rounded-md px-1.5 leading-8 font-medium",
                id === "needs" ? "shrink-0 flex-nowrap" : "min-w-0",
                tab === id && "bg-(--surface-selected)",
              )}
            >
              <span className="min-w-0 truncate">{TAB_LABEL[id]}</span>
              {counts[id] > 0 ? (
                <span className="shrink-0 font-normal text-muted-foreground tabular-nums">
                  {counts[id]}
                </span>
              ) : null}
            </span>
            {id === "needs" && tab !== id && next !== undefined ? (
              // Under about six letters it would say nothing, so it leaves.
              <span className="@container/next w-0 flex-1 px-1.5">
                <span
                  data-captain-next=""
                  title={bannerTitle(next)}
                  className="block truncate text-muted-foreground [unicode-bidi:plaintext] @max-[4rem]/next:hidden"
                >
                  {bannerTitle(next)}
                </span>
              </span>
            ) : null}
          </button>
        ))}
        {action}
        {extras}
      </div>
      <section
        id={body}
        aria-label={drawn && TAB_LABEL[drawn]}
        inert={tab === undefined}
        className={cn(
          SLIDE,
          tab === undefined ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
      >
        {/* Clipped, not hidden: a row that scrolls itself into view cannot move it. */}
        <div className="flex min-h-0 min-w-0 flex-col overflow-clip">
          {drawn === undefined ? null : (
            <div className={cn(surface.divider, "flex min-h-0 min-w-0 flex-col bg-popover")}>
              {children}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

/** Why a row's one-click answer did not go. */
const Notice = ({ children }: { children: string }) => (
  <p
    role="alert"
    className={cn(FOOT_BAR, surface.divider, "m-0 items-start py-2 text-destructive-text")}
  >
    <Icon name="AlertTriangle" aria-hidden className="mt-px size-3.5 shrink-0" />
    <span data-captain-prose="" className="min-w-0 flex-1 break-words">
      {children}
    </span>
  </p>
);

/** Ships every change that is ready, once there are two or more. */
function ShipReadyButton(props: {
  ready: number;
  shipping: number;
  /** It can come up under a finger that is on its way to the button that was there. */
  late: boolean;
  onShip: (press: Press) => void;
}) {
  const { ready, shipping, late, onShip } = props;
  const several = ready > 1;
  const cameUp = useRef(Number.NEGATIVE_INFINITY);
  useLayoutEffect(() => {
    if (several) cameUp.current = performance.now();
  }, [several]);
  if (ready < 2 && shipping < 2) return null;
  return (
    <BannerButton
      action
      size="xs"
      variant="outline"
      className={cn(HEAD_BUTTON, "px-2.5 max-md:@max-xs:px-1.5")}
      disabled={shipping > 0}
      title="Ship every change that passed review and its checks. Each is checked once more first."
      onClick={(press) => {
        const fresh = late && performance.now() - cameUp.current < SETTLE_MS;
        if (press.detail === 0 || !fresh) onShip(press);
      }}
    >
      {shipping > 0 ? (
        <span>
          Sending<span className="max-md:@max-sm:sr-only"> {shipping}</span>…
        </span>
      ) : (
        // One text run, so the button's gap does not split it.
        <span>
          Ship {ready}
          <span className="@max-lg:sr-only"> ready</span>
        </span>
      )}
    </BannerButton>
  );
}

/** A button beside the tabs, as tall as they are. */
const HEAD_BUTTON = cn(SMALL_BOX, "h-6 text-xs max-md:h-8 pointer-coarse:h-8");

/** Rows a list shows before the rest fold: a wide pane's rows are one line, a narrow one's two. */
const WIDE_ROWS = 7;
const NARROW_ROWS = 5;

/** The list's scroller. A long list shows its first rows and a chevron for the rest. */
function Rows(props: {
  count: number;
  opened: boolean;
  /** The list's own layout. */
  className?: string;
  children: ReactNode;
}) {
  const { count, opened, className = "flex flex-col", children } = props;
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const long = count > NARROW_ROWS;
  const folded = long && !expanded && !opened;
  const wideToo = count > WIDE_ROWS;
  const handle = (
    <button
      type="button"
      aria-expanded={!folded}
      aria-controls={id}
      aria-label={folded ? `Show all ${count}` : "Show fewer"}
      title={folded ? `Show all ${count}` : "Show fewer"}
      className={cn(
        FOCUS_OUTLINE,
        "flex h-9 w-full items-end justify-center text-muted-foreground hover:text-foreground max-md:h-11 pointer-coarse:h-11",
        !wideToo && "@2xl:hidden",
        folded
          ? "absolute inset-x-0 bottom-0 bg-linear-to-b from-popover/0 to-popover to-80%"
          : cn(surface.divider, "items-center"),
      )}
      onClick={() => setExpanded(folded)}
    >
      <Icon name={folded ? "ChevronDown" : "ChevronUp"} aria-hidden className="size-4" />
    </button>
  );
  return (
    <div className="relative flex min-h-0 min-w-0 flex-col">
      <div
        ref={fadeEdges}
        data-captain-body=""
        className={cn(
          "min-h-0 min-w-0 scroll-py-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          folded && "max-h-[20.5rem]",
          folded && (wideToo ? "@2xl:max-h-69" : "@2xl:max-h-none"),
        )}
      >
        <div>
          <ul id={id} className={cn("m-0 list-none p-0", className)}>
            {children}
          </ul>
          {long && expanded && !opened ? handle : null}
        </div>
      </div>
      {folded ? handle : null}
    </div>
  );
}

type RowProps = Omit<OpenItemProps, "item"> & {
  item: QueueItem;
  first: boolean;
  open: boolean;
  /** False for a lone item, which stays open. */
  closable: boolean;
  /** Its answer is on the way to the Captain, or has reached the server. */
  sent: "sending" | "sent" | null;
  /** Why the server just refused to ship it. */
  stop: string | undefined;
  onToggle: () => void;
  onReady: (askId: string, ready: boolean) => void;
  onShip: (askId: string, press: Press) => void;
  onHurry: Settled;
  onNotice: (message: string | null) => void;
};

/** One item: its row, or, opened, everything about it. */
function Row(props: RowProps) {
  const { item, first, open, sent, focusReturnRef, captainId, now, taskUrlOf } = props;
  const body = useId();
  const node = useRef<HTMLLIElement>(null);
  const toggled = useRef(false);
  useLayoutEffect(() => {
    // A row opened near the bottom would show only its title.
    if (open) node.current?.scrollIntoView({ block: "nearest" });
    // Its row and its open title are two buttons: focus goes from the pressed one to the other.
    if (!toggled.current) return;
    toggled.current = false;
    node.current
      ?.querySelector<HTMLElement>("[data-captain-toggle]")
      ?.focus({ preventScroll: true });
  }, [open]);
  const onToggle = () => {
    toggled.current = true;
    props.onToggle();
  };
  const shown = { ...props, onToggle, body };
  const ref = useCallback(
    (each: HTMLLIElement | null) => {
      node.current = each;
      return focusReturnRef(each);
    },
    [focusReturnRef],
  );
  return (
    <li
      ref={ref}
      data-captain-item={item.key}
      data-open={open ? "" : undefined}
      className={cn("min-w-0", !first && surface.divider)}
    >
      {sent !== null ? (
        <SentRow item={item} sent={sent} />
      ) : open ? (
        <OpenHead {...shown} />
      ) : (
        <ClosedRow {...shown} />
      )}
      {open ? (
        <div id={body} className="flex min-w-0 flex-col gap-3">
          <OpenMeta {...{ captainId, item, now, taskUrlOf }} />
          <OpenItem {...props} />
        </div>
      ) : null}
    </li>
  );
}
type ShownRow = RowProps & { body: string };

/** A row by what can be done from it: ship the change, take the one way forward, or just open it. */
function ClosedRow(props: ShownRow) {
  const { item } = props;
  if (item.kind === "ask" && isShipAsk(item)) return <ShipRow {...props} item={item} />;
  if (item.kind === "blocked" || (item.kind === "health" && item.action !== null))
    return <ActionRow {...props} item={item} />;
  return <PlainRow {...props} />;
}

const glyph = (item: QueueItem, tone = bannerIcon(item).tone) => (
  <Icon name={bannerIcon(item).name} aria-hidden className={cn("size-3.5 shrink-0", tone)} />
);

/** Green ships in one click, amber needs a look first, and neither is known until its review loads. */
const shipTone = (hold: ShipHold | null | undefined) =>
  hold === undefined ? undefined : hold === null ? "text-success-foreground" : "text-warning-text";

/** An opened item's glyph, where its closed row has it. */
function OpenGlyph({ captainId, item }: Pick<ShownRow, "captainId" | "item">) {
  const { hold } = useShipHold(captainId, item);
  return glyph(item, item.kind === "ask" && isShipAsk(item) ? shipTone(hold) : undefined);
}

/** The few words that tell an item's own buttons from its neighbours'. */
const nameOf = (item: QueueItem) => item.task ?? bannerTitle(item);

/**
 * An opened item's title, and Dismiss beside it: in the same place for every kind, in view before
 * any of the text, and at the far end from the answers. Where a closed row has its X at the edge,
 * so has this one its Dismiss. The chevron then follows the title, never within 13.5rem of the edge:
 * closing slides the closed row's button, which can be Ship, or the list's Ship N ready to there,
 * and whoever presses once more where the chevron was must not ship.
 */
function OpenHead({ captainId, item, closable, onToggle, onDismiss, body }: ShownRow) {
  const title = bannerTitle(item);
  const className = cn(
    FOCUS_OUTLINE,
    "col-span-full row-start-1 grid min-w-0 grid-cols-subgrid items-center px-3.5 pt-3 pb-0.5 text-start text-base font-semibold tracking-tight max-md:min-h-11 pointer-coarse:min-h-11",
  );
  const inside = (
    <span className="flex min-w-0 items-center gap-2.5">
      <OpenGlyph captainId={captainId} item={item} />
      <span
        data-captain-title=""
        title={title}
        className="min-w-0 flex-1 truncate [unicode-bidi:plaintext]"
      >
        {title}
      </span>
    </span>
  );
  return (
    <div
      className={cn(
        "grid min-w-0 gap-x-1.5",
        closable
          ? "grid-cols-[minmax(0,1fr)_auto_auto] @lg:grid-cols-[fit-content(calc(100%-15rem))_auto_minmax(0,1fr)_auto] @lg:pe-2"
          : "grid-cols-[minmax(0,1fr)_auto] pe-1",
      )}
    >
      {closable ? (
        <button
          type="button"
          data-captain-toggle=""
          aria-expanded
          aria-controls={body}
          className={cn(className, "@lg:-me-2")}
          onClick={onToggle}
        >
          {inside}
          <Icon
            name="ChevronUp"
            aria-hidden
            className="col-start-3 size-3.5 text-muted-foreground @lg:col-start-2"
          />
        </button>
      ) : (
        // Focus comes here when the item before it is dismissed.
        <h3 data-captain-toggle="" tabIndex={-1} className={cn(className, "m-0")}>
          {inside}
        </h3>
      )}
      <DismissButton
        of={nameOf(item)}
        className={cn(
          ROW_BUTTON,
          "col-start-2 row-start-1 mt-2.5 self-start",
          // A finger that aims for the chevron has 44px of its own.
          closable && "@max-lg:max-md:me-2.5 @max-lg:pointer-coarse:me-2.5 @lg:col-start-4",
        )}
        onDismiss={(press) => onDismiss(item, press)}
      />
    </div>
  );
}

/** What a closed row's button does. Without `run` it opens the row. */
type RowAction = {
  label: string;
  /** What a screen reader hears; the label and the item, if not told. */
  name?: string;
  title?: string;
  /** The one filled button: it ships. */
  primary?: boolean;
  disabled?: boolean;
  run?: (press: Press) => void;
};

/** The word for what waits inside a row, where its button only opens it. */
const NEXT_STEP: Record<BannerKind, string> = {
  ship: "Review",
  plan: "Review",
  decision: "Answer",
  improve: "Answer",
  access: "Start",
  blocked: "View",
  health: "View",
  blocker: "View",
  answer: "View",
  result: "View",
};
const nextStep = (item: QueueItem): string =>
  stepsDone(item) > 0 ? "Resume" : NEXT_STEP[bannerKind(item)];

/** When a button last changed what it does: a press just after was aimed at what it did before. */
function useChangedAt(value: string) {
  const seen = useRef({ value, at: Number.NEGATIVE_INFINITY });
  useLayoutEffect(() => {
    if (seen.current.value !== value) seen.current = { value, at: performance.now() };
  }, [value]);
  return seen;
}

/** A row that opens wherever it is pressed, but for its own button and Dismiss. */
function OpeningRow(
  props: ShownRow & { icon: ReactNode; fact: ReactNode; dim?: boolean; action?: RowAction },
) {
  const { item, body, onToggle, icon, fact, dim, onDismiss } = props;
  const { action = { label: nextStep(item) } } = props;
  const { label, run } = action;
  const [toggle, setToggle] = useState<HTMLButtonElement | null>(null);
  // A refresh can put another button in the place of one, as when a change no longer passes.
  const endRef = useFocusReturn(toggle);
  const changed = useChangedAt(label);
  // An update has nothing to answer, so Dismiss is its one button.
  const asks = needsUser(item);
  const dismiss = (
    <DismissButton
      of={nameOf(item)}
      bare={asks}
      // A mouse presses only what it sees, so the kit's wider target is for a finger alone.
      className={
        asks
          ? cn(
              SMALL_BOX,
              "size-6.5 px-0 max-md:size-8.5 pointer-fine:after:hidden pointer-coarse:size-8.5",
            )
          : END_BUTTON
      }
      onKeyDown={noEnter}
      onDismiss={(press) => onDismiss(item, press)}
    />
  );
  // The space around a button is the row's own, so a press there opens it.
  const lane = "pointer-events-none relative row-start-1 [&>button]:pointer-events-auto";
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] pe-2">
      <button
        ref={setToggle}
        type="button"
        data-captain-toggle=""
        aria-expanded={false}
        aria-controls={body}
        // It is the whole row, under the buttons: all that is no other button opens it.
        className={cn(
          BANNER_CONTROL,
          FOCUS_OUTLINE,
          "col-span-full row-start-1 -me-2 grid min-w-0 grid-cols-subgrid items-center",
        )}
        onClick={onToggle}
      >
        <span className={ROW_GRID}>
          <RowLine
            icon={icon}
            title={bannerTitle(item)}
            taskKey={item.task}
            fact={fact}
            dim={dim}
          />
        </span>
      </button>
      {/* A button that does something else is another button, so none keeps the focus of the last. */}
      <span key={label} ref={endRef} className={cn(ROW_END, lane, "col-start-2")}>
        {asks ? (
          <BannerButton
            size="xs"
            variant={action.primary ? "default" : "outline"}
            className={cn(action.primary && BANNER_PRIMARY, END_BUTTON)}
            disabled={action.disabled}
            title={action.title}
            aria-label={action.name ?? `${label} ${nameOf(item)}`}
            data-captain-opens={run === undefined ? "" : undefined}
            onKeyDown={action.primary ? noEnter : undefined}
            onClick={(press) => {
              if (run === undefined) onToggle();
              else if (press.detail === 0 || performance.now() - changed.current.at >= SETTLE_MS)
                run(press);
            }}
          >
            {label}
          </BannerButton>
        ) : (
          dismiss
        )}
      </span>
      {asks ? <span className={cn(ROW_EDGE, lane, "col-start-3")}>{dismiss}</span> : null}
    </div>
  );
}

/** Enter on a row just reached by keyboard must not ship or dismiss it; Space and a click do. */
const noEnter = (event: KeyboardEvent) => {
  if (event.key === "Enter") event.preventDefault();
};

const ROW_BUTTON = cn(
  SMALL_BOX,
  "h-6.5 px-2.5 text-xs max-md:h-8.5 max-md:px-3 pointer-coarse:h-8.5",
);

/** A closed row's button fills its lane, so the buttons are one width down the list. */
const END_BUTTON = cn(ROW_BUTTON, "w-full px-0 max-md:px-0");

function ShipRow(props: ShownRow & { item: AskItem }) {
  const { captainId, item, stop, onReady, onShip } = props;
  const { hold: read, preview } = useShipHold(captainId, item);
  const hold: ShipHold | null | undefined =
    stop === undefined ? read : (read ?? { reason: stop, failed: false });
  const ready = hold === null;
  const { id } = item;
  useEffect(() => {
    onReady(id, ready);
    return () => onReady(id, false);
  }, [id, ready, onReady]);
  return (
    <OpeningRow
      {...props}
      icon={glyph(item, shipTone(hold))}
      fact={
        hold ? (
          <Fact tone={hold.failed ? "bad" : "warn"}>{hold.reason}</Fact>
        ) : preview === null ? (
          <StillSkeleton className="h-2 w-16" />
        ) : (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
            <span className="text-success-foreground">+{preview.totalAdditions}</span>
            <span className="text-destructive-text">−{preview.totalDeletions}</span>
          </span>
        )
      }
      action={
        hold
          ? undefined
          : {
              label: "Ship",
              title: ready ? undefined : "Checking the change",
              primary: true,
              disabled: !ready,
              run: (press) => onShip(id, press),
            }
      }
    />
  );
}

/** What a row says about its item, unless a blocker is folded into it: that comes first. */
const RowFact = ({ item, children }: { item: QueueItem; children: string }) =>
  hasBlocker(item) ? <Fact tone="warn">Blocker</Fact> : <Fact>{children}</Fact>;

const BLOCKED_FACT = { approval: "Approval", question: "Question", plan: "Plan" } as const;
function blockedFact(item: BlockedItem): string {
  if (item.secret) return plural(item.secret.count ?? item.secret.names.length, "secret");
  if (item.sudo) return "Password";
  if (item.plan) return "Plan";
  const kind = item.interactionKind.toLowerCase();
  const known = (["approval", "question", "plan"] as const).find((each) => kind.includes(each));
  return known ? BLOCKED_FACT[known] : "Form";
}

/** A paused crew thread, or a Captain problem: its one way forward is on the row. */
function ActionRow(props: ShownRow & { item: BlockedItem | HealthItem }) {
  const { captainId, item, root, onNotice, onHurry } = props;
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const layout = useSplitLayoutReader();
  const commands = useItemCommands(captainId, item.key, root, onNotice);
  const actions = itemActions(item, { ...commands, navigate, sdk, layout, captainId, root });
  // A crew thread's form, rather than a browser it also holds open.
  const action = actions.find((each) => !each.direct) ?? actions[0];
  const label = item.kind === "health" && action?.label.startsWith("Retry") ? "Retry" : "Open";
  return (
    <OpeningRow
      {...props}
      icon={glyph(item)}
      fact={
        item.kind === "blocked" ? (
          <RowFact item={item}>{blockedFact(item)}</RowFact>
        ) : (
          <Fact tone="warn">{deliveryLabel(item)}</Fact>
        )
      }
      action={
        action && {
          label,
          name: `${action.label}: ${bannerTitle(item)}`,
          title: action.tooltip ?? action.label,
          run: (press) => onHurry(press, action.run),
        }
      }
    />
  );
}

/** How many of its guided steps are behind it; 0 for an item without any. */
const stepsDone = (item: QueueItem): number =>
  isStepsAsk(item) ? (item.stepProgress?.outcomes.filter((each) => each != null).length ?? 0) : 0;

function plainFact(item: QueueItem, now: number): string {
  if (isStepsAsk(item)) return `${stepsDone(item)} of ${plural(item.steps.length, "step")}`;
  if (item.kind === "ask") {
    if (item.askKind === "plan") return "Plan";
    if (item.askKind === "access") return "Access";
    return plural(item.options.length, "option");
  }
  return item.since === null ? "" : `${age(now, item.since)} ago`;
}

function PlainRow(props: ShownRow) {
  const { item, now } = props;
  return (
    <OpeningRow
      {...props}
      icon={glyph(item)}
      fact={<RowFact item={item}>{plainFact(item, now)}</RowFact>}
      dim={isNote(item) && item.seenAt !== null}
    />
  );
}

/** An answered item, still in its place so nothing moves under the pointer. */
function SentRow({ item, sent }: { item: QueueItem; sent: "sending" | "sent" }) {
  return (
    <div className={cn(TOUCH_ROW, "flex min-w-0 items-center pe-2")} data-captain-sent={sent}>
      <span className={ROW_GRID}>
        <RowLine
          icon={glyph(item, "text-muted-foreground")}
          title={bannerTitle(item)}
          taskKey={item.task}
          fact={
            <output className="flex min-w-0 items-center gap-1 text-muted-foreground">
              {sent === "sent" ? (
                <Icon name="Check" aria-hidden className="size-3 shrink-0" />
              ) : null}
              <Fact>{sent === "sent" ? "Sent" : "Sending…"}</Fact>
            </output>
          }
          dim
        />
      </span>
      <span className={ROW_END} />
      <span className={ROW_EDGE} />
    </div>
  );
}

/** What is snoozed, and the way back to it: the Overview's Snoozed list. */
function SnoozedChip(props: { captainId: string; count: number; className?: string }) {
  const { captainId, count, className } = props;
  const panel = useAppPanel();
  if (count === 0) return null;
  const label = `${count} snoozed: open the list`;
  return (
    <BannerButton
      action
      tone="muted"
      data-testid="captain-later-chip"
      aria-label={label}
      title={label}
      className={cn(HEAD_BUTTON, "gap-1 px-2 font-normal tabular-nums", className)}
      onClick={() => {
        revealSnoozed(captainId);
        panel.openTab({ tab: OVERVIEW_TAB });
      }}
    >
      <Icon name="Clock" aria-hidden className="size-3.5!" />
      {count}
    </BannerButton>
  );
}

function OverviewIcon({ className }: { className?: string }) {
  const panel = useAppPanel();
  return (
    <BannerButton
      action
      tone="muted"
      aria-label="Overview"
      title="Open Overview"
      className={cn(HEAD_BUTTON, "px-2", className)}
      onClick={() => panel.openTab({ tab: OVERVIEW_TAB })}
    >
      <Icon name="LayoutList" aria-hidden className="size-3.5!" />
    </BannerButton>
  );
}

/** The banner as a single line, inset like the other cards above the composer. */
const LONE_LINE = "flex min-w-0 shrink-0 items-center gap-1.5 ps-3 pe-1.5";

function AllClear({ snoozed }: { snoozed: ReactNode }) {
  return (
    <div className={cn(LONE_LINE, "h-9 max-md:h-11 pointer-coarse:h-11")}>
      <Icon name="Check" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate font-medium">All clear</span>
      {snoozed}
      <OverviewIcon />
    </div>
  );
}

/** One line for every read that failed, so an empty list is never mistaken for an empty queue. */
function ProblemStrip(props: {
  problems: readonly ReadProblem[];
  alone: boolean;
  /** A retry that works takes the strip away, with the Retry button that has focus. */
  stripRef: RefCallback<HTMLElement>;
}) {
  const { problems, alone, stripRef } = props;
  if (problems.length === 0) return null;
  const retrying = problems.some((problem) => problem.retrying);
  const text = problems.map((problem) => problem.text).join(" · ");
  return (
    <div
      ref={stripRef}
      data-captain-read-problem=""
      className={cn(
        LONE_LINE,
        "min-h-9 text-muted-foreground",
        !alone && cn(surface.divider, "gap-2.5 ps-3.5"),
      )}
    >
      <Icon name="AlertTriangle" aria-hidden className="size-3.5 shrink-0 text-warning-text" />
      <output
        className="min-w-0 flex-1 truncate"
        title={problems.map((problem) => `${problem.text}: ${problem.reason}`).join("\n")}
      >
        {text}
      </output>
      <BannerButton
        action
        tone="muted"
        className={cn("shrink-0 px-2", retrying && "opacity-50")}
        // Not `disabled`, which would drop the focus of whoever just pressed it.
        aria-disabled={retrying}
        onClick={() => !retrying && problems.forEach((problem) => problem.retry())}
      >
        {retrying ? "Retrying…" : "Retry"}
      </BannerButton>
      {alone ? <OverviewIcon /> : null}
    </div>
  );
}
