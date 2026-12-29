import { AskDetail, useCaptainSource, useCaptainBadge } from "./captain";
import { clockSnapshot, subscribeClock } from "./clock";
import { priorPending, pendingQuery, combinePending } from "./pending";
import { limit } from "./queue";
import { Card } from "@bb-plugins/ui/card";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Badge } from "@bb-plugins/ui/badge";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Input } from "@bb-plugins/ui/input";
import { readMoves, writeMoves, undoMoves, editPrefix, refreshEdits, type Undo } from "./storage";
import {
  experimental_useSidebarThreads,
  definePluginApp,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { QueryClient, useQueries, useQuery } from "@tanstack/react-query";
import {
  useSyncExternalStore,
  memo,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  useState,
} from "react";
import { CompactButton as Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import type { contract } from "./server";
import {
  age,
  currentTab,
  levels,
  rows,
  selectedRow,
  sources,
  tabs,
  type Change,
  type Row,
  type State,
  type Tab,
} from "./model";
import "./style.css";

const timestamp = () => Date.now();
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30000 } } });
const movesKey = ["moves"];
const loadMoves = () => readMoves(localStorage);
function refreshMoves(ids: Iterable<string>) {
  client.setQueryData<State>(movesKey, (state) => refreshEdits(localStorage, state ?? {}, ids));
}
function useMoves() {
  const { data } = useQuery(
    {
      queryKey: movesKey,
      queryFn: loadMoves,
      initialData: loadMoves,
      staleTime: Infinity,
    },
    client,
  );
  return data;
}
// The badge owns background refresh. Both surfaces observe the same revisioned rows.
function useInbox(pane = true) {
  const rpc = useRpc<typeof contract>();
  // workaround:inbox/reread-threads
  // workaround:inbox/reread-threads begin
  // Turning bb's list off and on again is the one way to read it again after it failed.
  const [rereading, reread] = useState(false);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- bb has to see the list turned off first.
    if (rereading) reread(false);
  }, [rereading]);
  // workaround:inbox/reread-threads end
  const { threads, status: listed } = experimental_useSidebarThreads({
    experimental_lifecycles: ["active"],
    // workaround:inbox/reread-threads begin
    experimental_enabled: !rereading,
    // workaround:inbox/reread-threads end
  });
  const prior = priorPending(client);
  const agents = useQueries(
    {
      queries: threads
        .filter((t) => t.hasPendingInteraction && !t.isArchived && !t.isHidden)
        .map((t) =>
          pendingQuery(
            prior,
            t,
            (threadId, revision) => rpc.call("pending", { threadId, revision }),
            !pane,
          ),
        ),
      combine: combinePending,
    },
    client,
  );
  const { subscriptions, asks, status, ids } = useCaptainSource(
    client,
    threads,
    listed === "loading",
    pane,
  );
  const queries = [
    listed === "ready"
      ? agents
      : {
          isPending: listed !== "error",
          isSuccess: false,
          isError: listed === "error",
          // workaround:inbox/reread-threads begin
          refetch: async () => reread(true),
          // workaround:inbox/reread-threads end
        },
    status,
  ];
  const state = useMoves();
  const now = useSyncExternalStore(subscribeClock, clockSnapshot);
  const all = useMemo(
    () => [...rows("Agents", agents.data, state, now), ...rows("Captain", asks, state, now)],
    [asks, agents.data, state, now],
  );
  return { subscriptions, queries, all, now, ids, state };
}
function useBadge() {
  useEffect(() => {
    const changed = new Set<string>();
    let frame = 0;
    function receive(e: StorageEvent) {
      if (!e.key?.startsWith(editPrefix)) return;
      changed.add(e.key.slice(editPrefix.length));
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          refreshMoves(changed);
          changed.clear();
        });
    }
    window.addEventListener("storage", receive);
    return () => {
      window.removeEventListener("storage", receive);
      cancelAnimationFrame(frame);
    };
  }, []);
  const { all, ids, state, now } = useInbox(false);
  const keys = useCaptainBadge(client, ids);
  const count =
    keys.filter((k) => currentTab(state[k], now) === "Needs you").length +
    all.filter((r) => r.tab === "Needs you").length;
  return count ? { count, label: count + " need you" } : null;
}
function Glyph({ name }: { name: string }) {
  return <Icon name={name} className="size-4" aria-hidden />;
}
const loadHistory = limit(2);
function History({ row }: { row: Row }) {
  const rpc = useRpc<typeof contract>();
  const { data, isError, refetch } = useQuery(
    {
      queryKey: ["history", row.key],
      queryFn: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 180);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        });
        signal.throwIfAborted();
        return loadHistory(() => rpc.call("history", { threadId: row.target }), signal);
      },
    },
    client,
  );
  if (!data && !isError) return <Skeleton className="h-24" />;
  return (
    <>
      {!data && (
        <p>
          Couldn’t load the conversation.{" "}
          <Button variant="ghost" onClick={() => void refetch()}>
            Retry
          </Button>
        </p>
      )}
      {(data?.length ? data : [row]).map((m) => (
        <article key={m.sender + m.time + m.body.slice(0, 30)}>
          <Card size="sm" className="px-4">
            <header className="flex items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
              <Glyph name="Bot" />
              <span
                className="mr-auto truncate font-medium text-sm text-foreground"
                title={m.sender}
              >
                {m.sender}
              </span>
              {age(m.time)}
            </header>
            <p className="whitespace-pre-wrap wrap-anywhere leading-relaxed">{m.body}</p>
          </Card>
        </article>
      ))}
    </>
  );
}
const filters = ["Sort", "Priority", "Received"];
const classifications = [
  "Needs your attention",
  "Waiting for a reply",
  "Later",
  "Done",
  "Hide from inbox",
  "Rules ↗",
];
const empty = [
  "Nothing needs you.",
  "Nothing is running.",
  "Nothing is waiting for later.",
  "Nothing done yet. Finished threads wait in Needs you.",
];
function SourceGlyph({ source }: { source: string }) {
  return (
    <span
      data-agent={source === "Agents"}
      className="inline-flex shrink-0 items-center text-foreground data-[agent=true]:text-primary"
    >
      <Glyph name={source === "Captain" ? "Zap" : "Bot"} />
    </span>
  );
}

/** A Captain's name, until bb's thread list has it. */
const unnamed = <Skeleton className="inline-block h-3.5 w-24 align-middle" />;

const Mail = memo(function Mail({
  r,
  focused,
  selected,
  toggle,
  show,
}: {
  r: Row;
  focused: boolean;
  selected: boolean;
  toggle: (key: string, checked: boolean) => void;
  show: (key: string) => void;
}) {
  const tab = r.tab;
  const elapsed = age(tab === "Needs you" ? r.time : (r.moved ?? r.time));
  const status =
    tab === "Closed"
      ? r.hidden
        ? "Dream hid "
        : "You marked done "
      : tab === "In progress"
        ? "Waiting on " + r.sender + " "
        : "";
  return (
    <div
      className="group flex min-h-11 items-center rounded-md text-muted-foreground transition-colors hover:bg-accent data-[focused=true]:ring-1 data-[focused=true]:ring-inset data-[focused=true]:ring-ring data-[selected=true]:bg-muted motion-reduce:transition-none"
      data-selected={selected}
      data-focused={focused}
    >
      <Button
        variant="plain"
        size="icon"
        className="size-11! shrink-0 bg-transparent! text-muted-foreground aria-pressed:text-foreground"
        title={"Select " + r.title}
        aria-label={"Select " + r.title}
        aria-pressed={selected}
        onClick={() => toggle(r.key, !selected)}
      >
        {selected ? (
          <Glyph name="Check" />
        ) : (
          <>
            <span className="flex size-6 items-center justify-center rounded-md bg-muted/60 group-hover:hidden group-has-focus-visible:hidden">
              <SourceGlyph source={r.source} />
            </span>
            <span className="hidden group-hover:block group-has-focus-visible:block">
              <Glyph name="Square" />
            </span>
          </>
        )}
      </Button>
      <button
        className="grid min-h-11 min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 rounded-md py-2 pr-2 text-left focus-visible:ring-2 focus-visible:ring-ring @2xl:flex @2xl:gap-4 @2xl:pr-3"
        title={[r.sender, r.place, r.title, r.body].filter(Boolean).join(" · ")}
        onClick={() => {
          show(r.key);
        }}
      >
        <span
          className="truncate @2xl:basis-1/5 @2xl:shrink-0"
          title={[r.sender, r.place].filter(Boolean).join(" · ")}
        >
          <span className="font-medium text-foreground">{r.sender}</span> {r.place ?? unnamed}
        </span>
        <span className="col-span-3 row-start-2 truncate @2xl:flex-1">
          <span className="mr-2 font-medium text-foreground" title={r.title}>
            {r.title}
          </span>
          {r.body}
        </span>
        <span
          title={r.priority}
          aria-label={r.priority}
          className="col-start-2 row-start-1 flex h-3 shrink-0 items-end gap-px data-[urgent=true]:text-destructive data-[high=true]:text-primary"
          data-urgent={r.priority === "Urgent"}
          data-high={r.priority === "High"}
        >
          {["h-1", "h-1.5", "h-2", "h-3"].map((height, i) => (
            <span
              key={height}
              className={`w-0.5 rounded-full bg-current ${height} ${i >= 4 - levels.indexOf(r.priority) ? "opacity-20" : ""}`}
            />
          ))}
        </span>
        <time
          data-status={!!status}
          className="flex min-w-0 gap-1 whitespace-nowrap text-xs tabular-nums data-[status=true]:col-span-3 data-[status=true]:row-start-3 @2xl:w-16 @2xl:shrink-0 @2xl:justify-end @2xl:data-[status=true]:w-1/4"
          title={status + elapsed}
        >
          {status && <span className="truncate">{status}</span>}
          <span className="shrink-0">{elapsed}</span>
        </time>
      </button>
    </div>
  );
});
const commands = {
  done: "Done",
  later: "Later",
  hide: "Hide",
  undo: "Undo",
  filter: "Filter…",
  clear: "Clear filter",
};
type Action = keyof typeof commands;
const panels = new Map<HTMLElement, Partial<Record<Action, () => void>>>();
function focusedActions() {
  for (const [root, actions] of panels) if (root.contains(document.activeElement)) return actions;
  return undefined;
}

function useView() {
  const { subscriptions, queries, all, now } = useInbox();
  // The first count waits for every source; later ones follow each row.
  const [counted, setCounted] = useState(false);
  if (!counted && !queries.some((q) => q.isPending)) setCounted(true);
  const navigate = useBbNavigate();
  const [tab, setTab] = useState<Tab>("Needs you");
  const [source, setSource] = useState("All");
  const [sort, setSort] = useState("Priority");
  const [priority, setPriority] = useState<string[]>([]);
  const [received, setReceived] = useState("Any time");
  const [selected, select] = useState<string[]>([]);
  const [focus, setFocus] = useState("");
  const [detail, open] = useState(false);
  const [collapsed, collapse] = useState(false);
  const [menu, setMenu] = useState("");
  const [reason, setReason] = useState("");
  const [undo, setUndo] = useState<Undo>();
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);

  const { group, list } = useMemo(
    () => filterRows(all, tab, source, priority, received, sort, now),
    [all, tab, source, priority, received, sort, now],
  );
  const visibleTabs = useMemo(
    () => tabs.filter((t) => t !== "Later" || all.some((r) => r.tab === t)),
    [all],
  );
  if (!visibleTabs.includes(tab)) setTab("Needs you");
  const show = useCallback((key: string) => {
    setFocus(key);
    open(true);
  }, []);
  const toggle = useCallback(
    (key: string, checked: boolean) =>
      select((old) => (checked ? [...old, key] : old.filter((k) => k !== key))),
    [],
  );
  const current = collapsed ? undefined : selectedRow(list, focus, detail);
  if (detail && !current) open(false);
  const index = current ? list.indexOf(current) : -1;
  const visible = useMemo(() => new Set(list.map((r) => r.key)), [list]);
  const active = useMemo(
    () => (collapsed ? [] : selected.filter((k) => visible.has(k))),
    [collapsed, selected, visible],
  );
  useEffect(() => {
    root.current?.focus({ preventScroll: !detail });
  }, [detail]);
  useEffect(() => {
    if (!detail && focus)
      root.current?.querySelector("[data-focused=true]")?.scrollIntoView({ block: "nearest" });
  }, [focus, detail]);
  function reset() {
    select([]);
    setFocus("");
    open(false);
    collapse(false);
    setMenu("");
  }

  return {
    subscriptions,
    queries,
    counted,
    all,
    navigate,
    tab,
    setTab,
    source,
    setSource,
    sort,
    setSort,
    priority,
    setPriority,
    received,
    setReceived,
    select,
    focus,
    setFocus,
    detail,
    open,
    collapsed,
    collapse,
    menu,
    setMenu,
    reason,
    setReason,
    undo,
    setUndo,
    error,
    setError,
    root,
    group,
    list,
    current,
    index,
    active,
    visibleTabs,
    show,
    toggle,
    reset,
  };
}
type View = ReturnType<typeof useView>;
function focusList(view: View) {
  view.root.current?.focus({ preventScroll: true });
}
function filterRows(
  all: Row[],
  tab: Tab,
  source: string,
  priority: string[],
  received: string,
  sort: string,
  now: number,
) {
  const priorities = new Set(priority);
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  if (received === "This week") day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
  const group = all.filter((r) => r.tab === tab);
  const list = group
    .filter(
      (r) =>
        (source === "All" || source === r.source) &&
        (!priority.length || priorities.has(r.priority)) &&
        (received === "Any time" || r.time >= day.getTime()),
    )
    .sort(
      (a, b) =>
        (sort === "Priority" && levels.indexOf(a.priority) - levels.indexOf(b.priority)) ||
        b.time - a.time,
    );

  return { group, list };
}
function actionsFor(view: View) {
  const {
    navigate,
    current,
    index,
    list,
    active,
    detail,
    reason,
    setReason,
    setError,
    setMenu,
    select,
    open,
    setFocus,
    undo,
    setUndo,
    reset,
  } = view;
  function save(keys: string[], operation: () => void) {
    try {
      operation();
      refreshMoves(keys);
      setError("");
      return true;
    } catch {
      setError("Couldn’t save inbox changes.");
      return false;
    }
  }
  function update(change: Change) {
    if (!current) return;
    const keys = active.length && !detail ? active : [current.key];
    if (
      !save(keys, () =>
        setUndo(writeMoves(localStorage, keys, { ...change, ...(reason ? { reason } : {}) })),
      )
    )
      return;
    setMenu("");
    setReason("");
    if (change.tab) {
      focusList(view);
      select([]);
      open(false);
      const moved = new Set(keys);
      setFocus(list.slice(index + 1).find((r) => !moved.has(r.key))?.key ?? "");
    }
  }
  function move(tab: Tab, hidden = false) {
    update({ tab, hidden, moved: timestamp() });
  }
  function restore() {
    if (
      undo &&
      save(
        undo.map((edit) => edit.key),
        () => undoMoves(localStorage, undo),
      )
    ) {
      setUndo(undefined);
      reset();
    }
  }
  function step(delta: number) {
    focusList(view);
    setFocus(list[Math.max(0, Math.min(list.length - 1, index + delta))]?.key ?? "");
  }
  function original() {
    if (current) navigate.toThread(current.target);
  }
  function done() {
    move(view.tab === "Later" ? "Needs you" : "Closed");
  }
  return { update, move, restore, step, original, done };
}
type Actions = ReturnType<typeof actionsFor>;
function useKeys(view: View, actions: Actions) {
  const {
    root,
    detail,
    open,
    tab,
    setTab,
    menu,
    setMenu,
    current,
    list,
    select,
    reset,
    visibleTabs,
    undo,
    setSource,
    setPriority,
    setReceived,
    setSort,
  } = view;
  const { step, original, move, restore, done } = actions;
  const prefix = useRef(0);
  function rowShortcut(k: string) {
    const actions: Record<string, () => void> = {
      j: () => step(1),
      arrowdown: () => step(1),
      k: () => step(-1),
      arrowup: () => step(-1),
      enter: () => (detail ? original() : current && view.show(current.key)),
      e: done,
      h: () => move("Closed", true),
      x: () => move("Closed"),
      l: () => move("Later"),
      m: () => move("Needs you"),
      o: original,
      p: () => {
        if (current?.ask) return;
        if (current) view.show(current.key);
        setMenu("Priority");
      },
      pageup: () => root.current?.querySelector("section")?.scrollBy(0, -400),
      pagedown: () => root.current?.querySelector("section")?.scrollBy(0, 400),
    };
    const action = actions[k];
    if (!action) return false;
    action();
    return true;
  }

  function modified(k: string) {
    if (detail && (k === "arrowup" || k === "arrowdown"))
      return rowShortcut(k === "arrowup" ? "pageup" : "pagedown");
    if (k !== "a" || detail || view.collapsed) return false;
    select(list.map((r) => r.key));

    return true;
  }
  function jump(k: string) {
    if (k === "g") {
      prefix.current = timestamp() + 1200;
      return true;
    }
    if (timestamp() > prefix.current) return false;
    prefix.current = 0;
    const dest = tabs[["i", "p", "l", "e"].indexOf(k)];
    if (!dest) return false;
    // Consume g l even when Later is hidden, or l would defer the focused row.
    if (!visibleTabs.includes(dest)) return true;
    reset();
    setTab(dest);
    return true;
  }
  function handleGlobal(e: KeyboardEvent, k: string) {
    if (e.ctrlKey || e.metaKey) return modified(k);
    if (!menu && jump(k)) return true;
    if (k === "escape") {
      if (menu) setMenu("");
      else if (detail) open(false);
      else select([]);
    } else if (k === "tab" && !detail && !menu && e.target === root.current) {
      reset();
      const n = visibleTabs.length;
      setTab(visibleTabs[(visibleTabs.indexOf(tab) + (e.shiftKey ? -1 : 1) + n) % n]!);
    } else if (k === "u" || k === "z") restore();
    else return undefined;
    return true;
  }
  function keys(e: KeyboardEvent) {
    if (
      e.isComposing ||
      e.target instanceof HTMLTextAreaElement ||
      (e.target instanceof HTMLInputElement && e.target.type !== "checkbox") ||
      e.altKey
    )
      return;
    const k = e.key.toLowerCase();
    const handled = handleGlobal(e, k);
    if (handled === false) return;
    if (!handled) {
      if (
        !current ||
        menu ||
        (k === "enter" && e.target instanceof HTMLElement && e.target.closest("a,button"))
      )
        return;
      if (detail && current.ask && /^[1-4]$/.test(k)) {
        if (!e.repeat)
          root.current?.querySelector<HTMLButtonElement>(`[data-inbox-option="${k}"]`)?.click();
      } else if (!rowShortcut(k)) return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    el.addEventListener("keydown", keys);
    panels.set(el, {
      ...(current
        ? {
            done: () => rowShortcut("e"),
            later: () => rowShortcut("l"),
            hide: () => rowShortcut("h"),
          }
        : {}),
      ...(undo ? { undo: restore } : {}),
      ...(!detail
        ? {
            filter: () => setMenu("Filters"),
            clear: () => {
              setSource("All");
              setPriority([]);
              setReceived("Any time");
              setSort("Priority");
              reset();
            },
          }
        : {}),
    });
    return () => {
      panels.delete(el);
      el.removeEventListener("keydown", keys);
    };
  });
}
function menuFor(view: View, actions: Actions) {
  const {
    detail,
    menu,
    setMenu,
    priority,
    setPriority,
    received,
    setReceived,
    sort,
    setSort,
    source,
    group,
    list,
    reason,
    setReason,
  } = view;
  const { update, move } = actions;
  function choose(name: string, value: string) {
    if (name === "Filters") {
      setMenu(value);
      return;
    }
    if (name === "Sort") setSort(value);
    else if (name === "Received") setReceived(value);
    else if (name === "Priority" && detail) {
      update({ priority: value });
      return;
    } else if (name === "Priority") {
      setPriority(
        value === "Any"
          ? []
          : priority.includes(value)
            ? priority.filter((p) => p !== value)
            : [...priority, value],
      );
      return;
    } else if (name === "Automation") {
      update({ automation: value });
      return;
    } else {
      move(
        tabs[classifications.indexOf(value)] ?? "Closed",
        value === "Hide" || value === "Hide from inbox",
      );
      return;
    }
    setMenu("");
  }
  function popup(
    name: string,
    label: string,
    options: string[],
    checked: string[] = [],
    glyph?: string,
  ) {
    const nested = name === "Filters" && filters.includes(menu) && !detail;
    const submenus: Record<string, string[]> = {
      Sort: ["Priority", "Received"],
      Received: ["Today", "This week", "Any time"],
      Priority: ["Any", ...levels],
    };
    const choices: Record<string, string[]> = {
      Sort: [sort],
      Received: [received],
      Priority: priority.length ? priority : ["Any"],
    };
    const values = nested ? submenus[menu]! : options;
    const selected = nested ? choices[menu]! : checked;
    function hint(v: string, i: number) {
      if (selected.includes(v)) return "✓";
      if (name === "Filters" && !nested) return [sort, priority.join(", ") || "Any", received][i];
      return v === "Later" ? "24h" : "";
    }
    return (
      <Popover
        open={menu === name || nested}
        onOpenChange={(v) => {
          setMenu(v ? name : "");
          setReason("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            shape="round"
            size={glyph ? "icon-sm" : "sm"}
            className="min-w-0 shrink! border border-border data-[filtered=true]:bg-muted"
            title={label}
            aria-label={label}
            data-filtered={
              name === "Filters" &&
              (source !== "All" ||
                priority.length > 0 ||
                received !== "Any time" ||
                sort !== "Priority")
            }
          >
            {glyph ? (
              <Glyph name={glyph} />
            ) : (
              <>
                <span className="truncate">{label}</span>
                <Glyph name="ChevronDown" />
              </>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent
          onKeyDown={(e) => {
            if (
              name === "Priority" &&
              detail &&
              levels[Number(e.key) - 1] &&
              !(e.target instanceof HTMLInputElement)
            )
              update({ priority: levels[Number(e.key) - 1] });
          }}
          align="end"
          className="inbox-menu flex w-64 flex-col gap-1 p-1 text-sm"
          data-bb-plugin="inbox"
        >
          {nested && (
            <Button variant="ghost" onClick={() => setMenu("Filters")}>
              <Glyph name="ChevronLeft" /> {menu}
            </Button>
          )}
          {values.map((v, i) => (
            <Button
              key={v}
              className="w-full justify-start"
              variant="ghost"
              title={v}
              disabled={["Forward", "Ask an agent", "Rules ↗"].includes(v)}
              onClick={() => choose(nested ? menu : name, v)}
            >
              {name === "Filters" && !nested && (
                <Glyph name={["ArrowUpDown", "Zap", "Calendar"][i]!} />
              )}
              <span className="shrink-0">{v}</span>
              <span className="ml-auto truncate text-xs text-muted-foreground" title={hint(v, i)}>
                {hint(v, i)}
              </span>
              {name === "Filters" && !nested && <Glyph name="ChevronRight" />}
            </Button>
          ))}
          {name === "Filters" ? (
            <small className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
              Showing {list.length} of {group.length}
            </small>
          ) : (
            ["Classification", "Priority"].includes(name) && (
              <Input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                aria-label="Reason"
                placeholder="Add a reason (optional)"
              />
            )
          )}
        </PopoverContent>
      </Popover>
    );
  }

  return popup;
}
type Popup = ReturnType<typeof menuFor>;

function TabCount({ count }: { count: number }) {
  return (
    <span className="min-w-[3ch] shrink-0 text-xs tabular-nums text-muted-foreground">
      {count ? count.toLocaleString() : null}
    </span>
  );
}

function ThreadDetail({
  view,
  actions,
  popup,
  current,
}: {
  view: View;
  actions: Actions;
  popup: Popup;
  current: Row;
}) {
  const { index, tab, list, open } = view;
  const { step, original } = actions;
  const name = !current.ask ? current.title : current.place === "" ? "Captain" : current.place;
  return (
    <>
      <header className="flex min-h-14 items-center gap-1 border-b border-border">
        <Button variant="ghost" onClick={() => open(false)} title="Back to Inbox (Esc)">
          <Glyph name="ChevronLeft" />
          Inbox
        </Button>
        <span className="flex-1 truncate text-muted-foreground" title={name}>
          {name ?? unnamed}
        </span>
        <Button
          variant="ghost"
          title="Previous thread (K)"
          disabled={!index}
          onClick={() => step(-1)}
        >
          <Glyph name="ChevronUp" />
        </Button>
        <Button
          variant="ghost"
          title="Next thread (J)"
          disabled={index === list.length - 1}
          onClick={() => step(1)}
        >
          <Glyph name="ChevronDown" />
        </Button>
        {popup(
          "More",
          "More actions",
          ["Later", "Hide", "Forward", "Ask an agent"],
          [],
          "MoreHorizontal",
        )}
      </header>
      <section className="min-h-0 flex-1 overflow-y-auto overscroll-contain" key={current.key}>
        <main className="mx-auto flex max-w-4xl flex-col gap-4 px-1 py-6 @2xl:py-10">
          <h2 className="truncate text-xl font-semibold tracking-tight" title={current.title}>
            {current.title}
          </h2>
          {current.ask ? (
            <AskDetail ask={current.ask} row={current} original={original} report={view.setError} />
          ) : (
            <>
              <header className="mb-2 flex min-w-0 items-center gap-1 @2xl:gap-2">
                {popup("Classification", "Asks you", classifications, [
                  current.hidden ? "Hide from inbox" : classifications[tabs.indexOf(tab)]!,
                ])}
                {popup("Priority", current.priority, levels, [current.priority])}
                {popup(
                  "Automation",
                  current.automation ?? "Ask me first",
                  ["Ask me first", "Always ask", "Never automate"],
                  [current.automation ?? "Ask me first"],
                )}
              </header>
              <History row={current} />
            </>
          )}
        </main>
      </section>
      {!current.ask && (
        <footer className="mx-auto flex w-full max-w-4xl items-center gap-2 py-3">
          <Input className="min-w-0 flex-1" disabled placeholder="Reply…" aria-label="Reply" />
          <Button shape="round" onClick={original}>
            Open in bb
          </Button>
        </footer>
      )}
    </>
  );
}
function Threads({ view, actions, popup }: { view: View; actions: Actions; popup: Popup }) {
  const {
    tab,
    setTab,
    all,
    source,
    setSource,
    reset,
    group,
    undo,
    queries,
    collapsed,
    collapse,
    list,
    active,
    focus,
    show,
    toggle,
    select,
  } = view;
  const { restore, move, done } = actions;
  const selected = new Set(active);
  const relevant = queries.filter((_, index) => source === "All" || source === sources[index]);
  const waiting = list.length === 0 && relevant.some((q) => q.isPending);
  return (
    <>
      <nav className="mb-1 flex shrink-0 flex-col justify-between gap-1 border-b border-border py-1 @3xl:flex-row @3xl:items-center">
        <header className="flex min-h-11 min-w-0 items-center md:gap-1">
          {view.visibleTabs.map((t) => (
            <Button
              key={t}
              className="relative min-w-0 shrink! gap-0.5! bg-transparent! px-0.5! md:gap-1! text-muted-foreground hover:text-foreground aria-pressed:text-foreground md:px-2!"
              variant="ghost"
              title={t}
              aria-pressed={tab === t}
              onClick={() => {
                reset();
                setTab(t);
              }}
            >
              <span className="truncate">{t}</span>
              {tab === t && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-1 bottom-0 h-px bg-foreground"
                />
              )}
              <TabCount count={view.counted ? all.filter((r) => r.tab === t).length : 0} />
            </Button>
          ))}
        </header>
        <header className="flex min-h-11 min-w-0 items-center gap-1">
          {["All", ...sources].map((s, index) => (
            <Button
              key={s}
              className="min-w-0 shrink! max-md:px-1! max-md:gap-1! border border-border text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground"
              size="sm"
              shape="round"
              variant="ghost"
              aria-pressed={s === source}
              title={s}
              onClick={() => {
                reset();
                setSource(s);
              }}
            >
              {s !== "All" && <SourceGlyph source={s} />}
              <span className={s === "All" ? "truncate" : "sr-only @5xl:not-sr-only @5xl:truncate"}>
                {s}
              </span>
              {s !== "All" && (
                <span className="min-w-[3ch] shrink-0 text-xs tabular-nums text-muted-foreground">
                  {queries[index - 1]?.isSuccess
                    ? group.filter((r) => r.source === s).length.toLocaleString()
                    : "–"}
                </span>
              )}
            </Button>
          ))}

          <span className="ml-auto" />
          {undo && (
            <Button variant="ghost" title="Undo" onClick={restore}>
              Undo
            </Button>
          )}
          {popup("Filters", "Inbox view and filters", filters, [], "SlidersHorizontal")}
        </header>
      </nav>
      <section
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
        aria-busy={waiting}
      >
        {tab === "In progress" && (
          <Button
            variant="ghost"
            onClick={() => {
              select([]);
              collapse(!collapsed);
            }}
          >
            {collapsed ? "›" : "⌄"} Waiting for a reply {waiting ? "–" : list.length} · Sent
          </Button>
        )}
        {waiting &&
          !collapsed &&
          ["w-3/5", "w-4/5", "w-2/5", "w-1/2"].map((width) => (
            <div key={width} className="flex items-center gap-5 px-2.5 py-2 @2xl:h-11">
              <Skeleton className="size-6 shrink-0" />
              {/* A narrow row has two lines, and one more where it says its status. */}
              <div className="flex-1">
                <div className="flex h-[2lh] items-center">
                  <Skeleton className={"h-4 " + width} />
                </div>
                {(tab === "In progress" || tab === "Closed") && (
                  <div className="flex h-[1lh] items-center text-xs @2xl:hidden">
                    <Skeleton className="h-3 w-1/4" />
                  </div>
                )}
              </div>
            </div>
          ))}
        {!list.length && relevant.every((q) => q.isSuccess) && (
          <EmptyState
            icon="Inbox"
            className="h-full flex-col justify-center text-center"
            iconClassName="size-6"
            message={
              group.length ? "No threads match your current filters." : empty[tabs.indexOf(tab)]!
            }
          />
        )}
        {!collapsed &&
          list.map((r) => (
            <Mail
              key={r.key}
              r={r}
              focused={r.key === focus}
              selected={selected.has(r.key)}
              toggle={toggle}
              show={show}
            />
          ))}
      </section>
      {!!active.length && (
        <footer className="my-2 flex max-w-full shrink-0 self-end items-center gap-1 rounded-xl border border-border bg-popover p-1 shadow-lg">
          <Badge variant="count">{active.length} selected</Badge>
          <Button
            variant="ghost"
            onClick={() => {
              focusList(view);
              select([]);
            }}
          >
            Cancel
          </Button>
          <Button variant="ghost" onClick={() => move("Later")}>
            <Kbd className="hidden md:inline-flex">L</Kbd> Later
          </Button>
          <Button shape="round" onClick={done}>
            {tab === "Later" ? (
              "Back to inbox"
            ) : (
              <>
                <Kbd className="hidden md:inline-flex">E</Kbd> Done
              </>
            )}
          </Button>
        </footer>
      )}
      {/* A slow source failing must not displace another source's visible rows. */}
      {queries.map(
        (q, i) =>
          (source === "All" || sources[i] === source) &&
          q.isError && <Unavailable key={sources[i]} source={sources[i]!} retry={q.refetch} />,
      )}
    </>
  );
}
function Unavailable({ source, retry }: { source: string; retry: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="ghost"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void retry().finally(() => setBusy(false));
      }}
    >
      {source} unavailable · {busy ? "Retrying…" : "Retry"}
    </Button>
  );
}
function Inbox() {
  const fade = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(fade.current), []);

  const view = useView();
  const { error, detail, current, root } = view;
  const actions = actionsFor(view);
  useKeys(view, actions);
  const popup = menuFor(view, actions);
  return (
    <div
      role="application"
      onScrollCapture={(e) => {
        const area = e.target;
        if (!(area instanceof HTMLElement) || area.tagName !== "SECTION") return;
        const fraction = area.clientHeight / area.scrollHeight;
        area.style.setProperty("--thumb", 100 * fraction + "%");
        area.style.setProperty("--offset", (100 * area.scrollTop) / area.scrollHeight + "%");
        area.dataset.scrolling = "true";
        clearTimeout(fade.current);
        fade.current = setTimeout(() => delete area.dataset.scrolling, 700);
      }}
      aria-label="Inbox"
      className="dream @container relative flex h-full min-h-0 flex-col bg-background px-2 text-sm text-foreground outline-none md:px-5"
      data-bb-plugin="inbox"
      tabIndex={-1}
      ref={root}
    >
      {view.subscriptions}
      {detail && current ? (
        <ThreadDetail view={view} actions={actions} popup={popup} current={current} />
      ) : (
        <Threads view={view} actions={actions} popup={popup} />
      )}
      {error && (
        <p role="alert" className="shrink-0 px-2 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
export default definePluginApp((app) => {
  app.commands.register({
    id: "open-inbox",
    title: "Open Inbox",
    run: ({ navigate }) => navigate.toPluginPanel("inbox"),
  });
  for (const key of Object.keys(commands) as Action[]) {
    app.commands.register({
      id: key,
      title: "Inbox: " + commands[key],
      experimental_keyScope: "pluginPage",
      isAvailable: () => !!focusedActions()?.[key],
      run: () => {
        focusedActions()?.[key]?.();
      },
    });
  }
  app.slots.navPanel({
    id: "inbox",
    title: "Inbox",
    icon: "Inbox",
    path: "inbox",
    component: Inbox,
    experimental_useBadge: useBadge,
  });
});
