/**
 * The banner on a Captain's thread: what needs the user, what is running, and what is news, as
 * lists you answer on. One row opens at a time, in place. A plan is approved and a change shipped
 * from its row; a question opens first. On a phone a list shows two rows until the user asks for
 * all of them.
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
import { flushSync } from "react-dom";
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
import { PLAN_APPROVE } from "../contract/ask-answer.ts";
import { type CaptainTaskItem, isAtMerge } from "../contract/rpc.ts";
import { SHIP_ANSWER, type ShipHold } from "../contract/ship.ts";
import { useFormPollOwner, useSplitLayoutReader } from "./banner-actions.tsx";
import {
  BANNER_CONTROL,
  BannerButton,
  DismissButton,
  DismissRefusalBar,
  FOOT_BAR,
  useDismiss,
  type Press,
  type ItemRead,
} from "./banner-dismiss.tsx";
import { useSeeNote } from "./banner-notes.tsx";
import { createKeyedStore } from "./collapsed-storage.ts";
import { Fact, FOLDED_ROW, ROW_EDGE, ROW_END, ROW_GRID, RowLine } from "./banner-row.tsx";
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
  type ShipLive,
} from "./item-controls.tsx";
import { OpenItem, OpenMeta, useItemUi, type OpenItemProps } from "./open-item.tsx";
import { OVERVIEW_TAB } from "./overview-default.ts";
import { plural, useCaptainMutation } from "./rpc-hooks.ts";
import { SETTLE_MS, useMeant } from "./loading.tsx";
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
  /** False while the tasks are not read, failed to, or are still loading in Tasks. */
  tasksRead: boolean;
  problems: readonly ReadProblem[];
  refetch: (read: ItemRead) => void;
  snoozed: number;
  now: number;
};

/** How long a refusal stays: long enough to read, and past the refresh that shows the new facts. */
const BRIEFLY_MS = 10_000;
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

/**
 * What a phone's banner holds for each Captain as long as bb stays loaded, across a visit to
 * another thread: whether its lists show all their rows, and whether a row was opened or closed
 * since, without which one left open earlier stays closed. bb opened again starts with two rows.
 */
export const phoneExpanded = createKeyedStore(false);
export const phoneChose = createKeyedStore(false);

/** Which row is open, kept across a remount of the pane. */
type Chosen = [string | null, (key: string | null) => void];
function useSelectedKey(captainId: string, phone: boolean): Chosen {
  const storageKey = `captain.banner.selected.${captainId}`;
  const [selected, setSelected] = useState(() => {
    if (phone && !phoneChose.get(captainId)) return null;
    try {
      return window.sessionStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const select = useCallback(
    (key: string | null) => {
      setSelected(key);
      phoneChose.set(captainId, true);
      try {
        if (key === null) window.sessionStorage.removeItem(storageKey);
        else window.sessionStorage.setItem(storageKey, key);
      } catch {
        // Storage off or full: the row stays open as long as this pane.
      }
    },
    [captainId, storageKey],
  );
  return [selected, select];
}

/** Focus goes to `home` when a part of the banner that holds it leaves the page, or folds. */
function useFocusReturn(home: HTMLElement | null): RefCallback<HTMLElement> {
  const lost = useRef(false);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    // Something else may have taken the focus of a part that left.
    const gone = lost.current && focused === document.body;
    const folded = home?.contains(focused) && focused?.closest("li[hidden]");
    lost.current = false;
    if (gone || folded) home?.focus({ preventScroll: true });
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
 * The list on show: the one the user picked, else Updates while one is open there (`reading`),
 * else the first that has anything in it.
 */
function useTab(lists: Record<TabId, readonly unknown[]>, reading: boolean, tasksRead: boolean) {
  const tabs = (["needs", "running", "updates"] as const).filter((id) => lists[id].length > 0);
  const [picked, pick] = useState<TabId | null>(null);
  // Tasks that come in late leave Updates on show, for as long as it has any.
  const [read, setRead] = useState(tasksRead);
  if (read !== tasksRead) {
    setRead(tasksRead);
    if (tasksRead && tabs[0] === "running" && tabs[1] === "updates") pick("updates");
  }
  if (picked === "updates" && lists.updates.length === 0) pick(null);
  /** How often the user chose a list; one also comes forward on its own. */
  const [picks, setPicks] = useState(0);
  const onPick = (id: TabId) => {
    pick(id);
    setPicks((n) => n + 1);
  };
  // The first thing to need the user brings its list forward, unless something is being read.
  const waiting = lists.needs.length > 0;
  const [waited, setWaited] = useState(waiting);
  if (waited !== waiting) {
    setWaited(waiting);
    if (waiting) pick(picked === "running" ? "needs" : null);
  }
  const wanted = picked ?? (reading ? "updates" : null);
  return { tabs, tab: wanted !== null && tabs.includes(wanted) ? wanted : tabs[0], picks, onPick };
}

/** How many rows of a list a phone shows until the user asks for all of them. */
const FEW = 2;

/**
 * Slides a phone's list between its first rows and all of them, as bb slides a card above the
 * composer. `change` folds or shows the rest at once.
 */
function slideRows(body: HTMLElement | null | undefined, still: boolean, change: () => void) {
  if (still || !body?.animate) return change();
  const from = body.offsetHeight;
  // Rows that fold are drawn until the list has slid over them: see `FOLDED_ROW`.
  body.dataset["captainSliding"] = "";
  flushSync(change);
  for (const running of body.getAnimations()) running.cancel();
  const rows = [...body.querySelectorAll<HTMLElement>("[data-captain-rows] > li")];
  const last = rows.findLast((row) => !row.hidden);
  if (last !== rows.at(-1)) body.scrollTop = 0;
  const shown = last!.getBoundingClientRect().bottom - rows[0]!.getBoundingClientRect().top;
  const to = Math.min(body.offsetHeight, shown);
  body.animate(
    { height: [`${from}px`, `${to}px`] },
    { duration: 200, easing: "ease-out" },
  ).onfinish = () => delete body.dataset["captainSliding"];
}

/** Which rows a phone leaves out, and the press that shows them all or goes back. */
function useFold(
  captainId: string,
  root: HTMLElement | null,
  /** `openAt`: the place of the row that is open, or -1. */
  { phone, openAt, select }: { phone: boolean; openAt: number; select: Chosen[1] },
) {
  const few = !phoneExpanded.use(captainId) && phone;
  const still = usePrefersReducedMotion();
  return {
    few,
    // An open row is never left out: past the second place, it shows in the second's stead.
    isFolded: (index: number) =>
      few && index > 0 && index !== openAt && (index >= FEW || openAt >= FEW),
    onFold: () =>
      slideRows(root?.querySelector<HTMLElement>("[data-captain-body]"), still, () => {
        if (!few && openAt >= FEW) select(null);
        phoneExpanded.set(captainId, few);
      }),
  };
}

/**
 * A phone's list also leaves room for one more card above the composer: without it, all rows push
 * the line with Less on it under bb's header. An open row needs that room for its answers.
 */
const LIST_ROOM = "max-md:[--room:max(8.25rem,100cqh_-_19.25rem)]";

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
 * another control lands somewhere else, and one from the keyboard is always meant. A phone's tabs
 * switch as the press starts, so there it is dropped from its start.
 */
function useDropSecondPress() {
  const toggled = useRef({ x: 0, y: 0, at: Number.NEGATIVE_INFINITY });
  const onPress = useCallback((event: MouseEvent) => {
    const { type, detail, clientX: x, clientY: y, timeStamp: at } = event;
    const pressed = event.target as Element;
    const starts = type === "mousedown";
    if (detail === 0 || (starts && !pressed.closest("[data-captain-switches]"))) return;
    const last = toggled.current;
    if (at - last.at < SETTLE_MS && Math.hypot(x - last.x, y - last.y) < FINGER_PX) {
      event.preventDefault();
      event.stopPropagation();
    } else if (starts || pressed.closest("button[data-captain-toggle], [data-captain-opens]")) {
      toggled.current = { x, y, at };
    }
  }, []);
  return { onClickCapture: onPress, onMouseDownCapture: onPress };
}

/**
 * The row that is open. Where there is room, a lone item that has to be read opens by itself, and
 * stays open when others join it; a change that passed stays one row. `auto` is the lone one,
 * which cannot close.
 */
function useOpenRow(
  captainId: string,
  needs: readonly QueueItem[],
  { shown, phone }: { shown: boolean; phone: boolean },
  chosen: Chosen,
) {
  const [selected, select] = chosen;
  const lone = needs.length === 1 && !phone ? needs[0] : undefined;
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
  const { captainId, tasks, problems, snoozed, now } = props;
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const lists = useLists(props);
  const { needs, updates, running, dismissal, recorded, onAnswered } = lists;
  // A closed row's own button can open a crew thread's form too.
  useFormPollOwner();
  const [notice, setNotice] = useBriefly<string | null>(null);
  const oneClick = useOneClickShip(captainId, root, onAnswered, setNotice);
  const phone = useIsCompactViewport();
  const chosen = useSelectedKey(captainId, phone);
  const [selected, select] = chosen;
  const { tabs, tab, picks, onPick } = useTab(lists, holds(updates, selected), props.tasksRead);
  const { ready, onReady } = useReady();
  const see = useSeeNote(captainId);
  const focusReturnRef = useFocusReturn(root);
  const { open, auto } = useOpenRow(captainId, needs, { shown: tab === "needs", phone }, chosen);
  const items = itemsOf(tab, lists);
  const state = useItemUi(open, setNotice, holds(items, open));
  const settled = useSettled(picks, items);
  const moveFocus = useFocusMove(root);
  const dropSecondPress = useDropSecondPress();
  const openAt = items.findIndex(({ key }) => key === open);
  const { few, isFolded, onFold } = useFold(captainId, root, { phone, openAt, select });
  const listId = useId();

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
        folded={isFolded(index)}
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
      <ProblemStrip problems={problems} alone={tab === undefined} stripRef={focusReturnRef} />
      <DismissRefusalBar refused={dismissal.refused} />
      {notice === null ? null : <Notice>{notice}</Notice>}
    </>
  );
  if (tab === undefined) {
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
  const count = lists[tab].length;
  return (
    <section
      {...frame}
      aria-label={`Captain: ${tabs.map((id) => `${counts[id]} ${TAB_LABEL[id].toLowerCase()}`).join(", ")}`}
      data-testid="captain-needs-you"
      data-captain-review={captainId}
      className={cn(FRAME, openAt < 0 && LIST_ROOM)}
      {...dropSecondPress}
    >
      <Tabs
        value={tab}
        onValueChange={(next) => onPick(next as TabId)}
        className="flex min-h-0 min-w-0 flex-col"
      >
        <div className="flex h-9 min-w-0 shrink-0 items-center justify-between gap-1.5 px-1.5 max-md:h-11 max-md:gap-0.5 pointer-coarse:h-11">
          <ListTabs tabs={tabs} counts={counts} phone={phone} />
          <div className="flex shrink-0 items-center gap-0.5">
            {tab === "needs" ? (
              <ShipReadyButton
                ready={shipIds.length}
                shipping={oneClick.shipping.size}
                late={phone}
                onShip={(press) => settled(press, () => void oneClick.ship(shipIds))}
              />
            ) : null}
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
            {/* Last, so that nothing that comes late moves it. */}
            <FoldButton
              {...{ phone, count, few, listId }}
              buttonRef={focusReturnRef}
              onClick={onFold}
            />
          </div>
        </div>
        <TabsContent
          value={tab}
          className={cn(surface.divider, "mt-0 flex min-h-0 min-w-0 flex-col bg-popover")}
        >
          {tab === "running" ? (
            <Rows
              id={listId}
              count={count}
              opened={false}
              phone={phone}
              className="flex flex-col @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_auto]"
            >
              {running.map((task, index) => (
                <RunningRow
                  key={task.key}
                  task={task}
                  divider={index > 0}
                  folded={isFolded(index)}
                  rowRef={focusReturnRef}
                />
              ))}
            </Rows>
          ) : (
            <Rows key={tab} id={listId} count={count} opened={openAt >= 0} phone={phone}>
              {items.map(row)}
            </Rows>
          )}
        </TabsContent>
      </Tabs>
      {strips}
      <output className="sr-only">{oneClick.said}</output>
    </section>
  );
}

function ListTabs(props: {
  tabs: readonly TabId[];
  counts: Record<TabId, number>;
  phone: boolean;
}) {
  const { tabs, counts, phone } = props;
  return (
    <TabsList className="h-auto min-w-0 gap-0.5 rounded-none bg-transparent p-0">
      {tabs.map((id) => (
        <TabsTrigger
          key={id}
          value={id}
          // A phone's line moves from under the finger when the next list is taller or shorter.
          data-captain-switches={phone ? "" : undefined}
          className={cn(
            "group/tab h-6 min-w-0 flex-none shrink px-2 text-xs @max-lg:gap-1 @max-lg:px-1.5 data-[state=active]:bg-(--surface-selected) data-[state=active]:shadow-none max-md:h-8 pointer-coarse:h-8",
            // As tall to the finger as the line it is on.
            "max-md:relative max-md:after:absolute max-md:after:-inset-x-px max-md:after:-inset-y-1.75",
            // Where a phone's line is short, the others give up their counts and then letters, and
            // last of all Needs you its count, but never its name.
            id === "needs" ? "max-md:min-w-min" : "max-md:min-w-11 max-md:shrink-999",
          )}
        >
          {/* A count that does not fit wraps out of sight there, and is still read out. */}
          <span className="contents max-md:flex max-md:h-7.5 max-md:min-w-0 max-md:flex-wrap max-md:content-start max-md:gap-x-1 max-md:overflow-hidden max-md:leading-7.5">
            <span className="min-w-0 truncate">{TAB_LABEL[id]}</span>
            {counts[id] > 0 ? (
              // On the narrowest phones the words come first; the tab's name keeps its count.
              <span className="shrink-0 font-normal text-muted-foreground tabular-nums @max-[19.5rem]:group-data-[state=inactive]/tab:sr-only">
                {counts[id]}
              </span>
            ) : null}
          </span>
        </TabsTrigger>
      ))}
    </TabsList>
  );
}

/** A phone's one control over how much of the list shows: all of it, or its first rows. */
function FoldButton(props: {
  phone: boolean;
  count: number;
  few: boolean;
  listId: string;
  buttonRef: RefCallback<HTMLElement>;
  onClick: () => void;
}) {
  const { phone, count, few, listId, buttonRef, onClick } = props;
  if (!phone || count <= FEW) return null;
  const [word, does] = few ? ["More", `show all ${count}`] : ["Less", `show ${FEW}`];
  return (
    <BannerButton
      ref={buttonRef}
      action
      // Its word says that the list is open; the fill of an open ghost button would say it twice.
      variant="plain"
      aria-label={`${word}, ${does}`}
      aria-expanded={!few}
      aria-controls={listId}
      data-captain-fold=""
      // The line moves from under the finger, and a row takes its place. In a short window it does
      // not, and the next press would undo this one.
      data-captain-opens=""
      className="h-11 min-w-11 px-1.5 font-normal"
      onClick={onClick}
    >
      {word}
    </BannerButton>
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
          <span className="max-md:@max-xs:sr-only">
            Sending<span className="max-md:@max-sm:sr-only"> {shipping}</span>
          </span>
          …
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

/**
 * The list's scroller. A long list shows its first rows and a chevron for the rest, but for a
 * phone's, whose `FoldButton` is on the line of tabs.
 */
function Rows(props: {
  id: string;
  phone: boolean;
  count: number;
  opened: boolean;
  /** The list's own layout. */
  className?: string;
  children: ReactNode;
}) {
  const { id, phone, count, opened, className = "flex flex-col", children } = props;
  const [expanded, setExpanded] = useState(false);
  const long = !phone && count > NARROW_ROWS;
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
        "flex h-9 w-full items-end justify-center text-muted-foreground hover:text-foreground pointer-coarse:h-11",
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
          <ul id={id} data-captain-rows="" className={cn("m-0 list-none p-0", className)}>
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
  /** A phone leaves it out until the user asks for all rows. */
  folded: boolean;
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
  const { item, first, folded, open, sent, focusReturnRef, captainId, now, taskUrlOf } = props;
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
  // A refused answer brings its button back under the pointer.
  const settled = useMeant(String(sent));
  const shown = { ...props, onToggle, body, settled };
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
      hidden={folded}
      className={cn("min-w-0", !first && surface.divider, folded && FOLDED_ROW)}
    >
      {sent !== null ? (
        <SentRow item={item} sent={sent} />
      ) : open ? (
        <OpenHead {...shown} />
      ) : (
        <ClosedRow {...shown} />
      )}
      {open ? (
        <div id={body} ref={focusReturnRef} className="flex min-w-0 flex-col gap-3">
          <OpenMeta {...{ captainId, item, now, taskUrlOf }} />
          <OpenItem {...props} />
        </div>
      ) : null}
    </li>
  );
}
type ShownRow = RowProps & {
  body: string;
  /** Whether a press is meant for the row as it is, rather than for what stood there before. */
  settled: (press: Press) => boolean;
};

/** A row by what can be done from it: ship the change, approve the plan, take the one way forward,
 * or just open it. */
function ClosedRow(props: ShownRow) {
  const { item } = props;
  if (item.kind === "ask" && isShipAsk(item)) return <ShipRow {...props} item={item} />;
  if (item.kind === "blocked" || (item.kind === "health" && item.action !== null))
    return <ActionRow {...props} item={item} />;
  return bannerKind(item) === "plan" ? <PlanRow {...props} /> : <PlainRow {...props} />;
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
 * and whoever presses once more where the chevron was must not ship. A small window's list has
 * its More there too, so the chevron is a rem further in.
 */
function OpenHead(props: ShownRow) {
  const { captainId, item, closable, onToggle, onDismiss, body, focusReturnRef } = props;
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
      ref={focusReturnRef}
      className={cn(
        "grid min-w-0 gap-x-1.5",
        closable
          ? "grid-cols-[minmax(0,1fr)_auto_auto] @lg:grid-cols-[fit-content(calc(100%-15rem))_auto_minmax(0,1fr)_auto] max-md:@lg:grid-cols-[fit-content(calc(100%-16rem))_auto_minmax(0,1fr)_auto] @lg:pe-2"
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
  /** It answers for the user, so Enter does not press it. */
  answers?: boolean;
  /** What the row says beside it: a press just after that changed was not meant for this. */
  settles?: string | undefined;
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

/** A row that opens wherever it is pressed, but for its own button and Dismiss. */
function OpeningRow(
  props: ShownRow & {
    icon: ReactNode;
    fact: ReactNode;
    dim?: boolean;
    /** Null while it is not known what the button does: its place stays empty. */
    action?: RowAction | null;
  },
) {
  const { item, body, onToggle, icon, fact, dim, onDismiss, settled } = props;
  const { action = { label: nextStep(item) } } = props;
  const label = action?.label ?? "";
  const [toggle, setToggle] = useState<HTMLButtonElement | null>(null);
  // A refresh can put another button in the place of one, as when a change no longer passes.
  const endRef = useFocusReturn(toggle);
  const meant = useMeant(`${label} ${action?.settles}`);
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
        {!asks ? (
          dismiss
        ) : action === null ? null : (
          <BannerButton
            size="xs"
            variant="default"
            className={cn(BANNER_PRIMARY, END_BUTTON)}
            title={action.title}
            aria-label={action.name ?? `${label} ${nameOf(item)}`}
            data-captain-opens={action.run === undefined ? "" : undefined}
            onKeyDown={action.answers ? noEnter : undefined}
            onClick={(press) => {
              if (action.run === undefined) onToggle();
              else if (settled(press) && meant(press)) action.run(press);
            }}
          >
            {label}
          </BannerButton>
        )}
      </span>
      {asks ? <span className={cn(ROW_EDGE, lane, "col-start-3")}>{dismiss}</span> : null}
    </div>
  );
}

/** Enter on a row just reached by keyboard must not answer or dismiss it; Space and a click do. */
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
  const { captainId, item, stop, onReady, onShip, onHurry } = props;
  const { hold: read, preview, ship, over } = useShipHold(captainId, item);
  const answer = useRowActions(props, ship).find((each) => each.label === SHIP_ANSWER);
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
        ) : preview === null ? null : (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
            <span className="text-success-foreground">+{preview.totalAdditions}</span>
            <span className="text-destructive-text">−{preview.totalDeletions}</span>
          </span>
        )
      }
      action={
        ship.caution === "unread"
          ? null
          : over || answer === undefined
            ? undefined
            : {
                label: SHIP_ANSWER,
                title: answer.tooltip,
                answers: true,
                settles: hold?.reason,
                // What the row does not speak against is read once more before it ships.
                run: (press) => (read === null ? onShip(id, press) : onHurry(press, answer.run)),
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

/** What the opened item offers, for a row that offers one of them itself. */
function useRowActions({ captainId, item, root, onNotice }: ShownRow, ship?: ShipLive) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const layout = useSplitLayoutReader();
  const commands = useItemCommands(captainId, item.key, root, onNotice);
  return itemActions(item, { ...commands, navigate, sdk, layout, captainId, root, ship });
}

/** A paused crew thread, or a Captain problem: its one way forward is on the row. */
function ActionRow(props: ShownRow & { item: BlockedItem | HealthItem }) {
  const { item, onHurry } = props;
  const actions = useRowActions(props);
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

function PlainRow(props: ShownRow & { action?: RowAction | undefined }) {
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

/** A plan, approved from its row. An older question about one may have no Approve: it only opens. */
function PlanRow(props: ShownRow) {
  const { item, onHurry } = props;
  const approve = useRowActions(props).find((each) => each.label === PLAN_APPROVE);
  return (
    <PlainRow
      {...props}
      action={
        approve && {
          label: approve.label,
          title: approve.tooltip,
          answers: true,
          settles: String(hasBlocker(item)),
          run: (press) => onHurry(press, approve.run),
        }
      }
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
