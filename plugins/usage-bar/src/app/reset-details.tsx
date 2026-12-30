import { Button } from "@bb-plugins/ui/button";
import type { ExperimentalSidebarFooterDisclosureProps } from "@get-bb/plugin-sdk/app";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ResetLink, SourceCredit } from "./reset-link.tsx";
import type { ResetStore, ResetView } from "./reset-store.ts";

const DAY_MS = 24 * 60 * 60_000;

/**
 * A time in the person's own zone and locale: "2:59 AM" today, "Wed 2:59 AM" within 6 days,
 * and "Dec 30, 2:59 AM" after that. Longer ago the day is enough, and fits the narrowest sidebar.
 */
export function localTime(time: number, now: number): string {
  const isToday = new Date(time).toDateString() === new Date(now).toDateString();
  const isNear = Math.abs(time - now) < 6 * DAY_MS;
  const day = isNear
    ? ({ weekday: "short" } as const)
    : ({ month: "short", day: "numeric" } as const);
  return new Intl.DateTimeFormat(undefined, {
    ...(isToday ? {} : day),
    ...(isNear || time > now ? ({ hour: "numeric", minute: "2-digit" } as const) : {}),
  }).format(time);
}

function Time({ at, now }: { at: number; now: number }) {
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long" });
  return (
    <time dateTime={new Date(at).toISOString()} title={full.format(at)}>
      {localTime(at, now)}
    </time>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex h-6 items-center justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate tabular-nums">{children}</dd>
    </div>
  );
}

function Retry({ store }: { store: ResetStore }) {
  const [isReading, setReading] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current!;
    // A read that worked takes this button away. Its focus stays in the details, which are
    // still in the page when this runs.
    return () => {
      if (document.activeElement === button)
        button.closest<HTMLElement>("[data-usage-bar-details]")?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <Button
      ref={ref}
      size="xs"
      variant="outline"
      className="shrink-0 aria-disabled:cursor-default aria-disabled:opacity-50 max-md:h-11 pointer-coarse:h-11"
      // Not `disabled`, which would drop the focus.
      aria-disabled={isReading}
      onClick={() => {
        if (isReading) return;
        setReading(true);
        void store.retry().finally(() => setReading(false));
      }}
    >
      {isReading ? "Reading…" : "Retry"}
    </Button>
  );
}

function Reading({
  view,
  store,
}: {
  view: Extract<ResetView, { status: "countdown" }>;
  store: ResetStore;
}) {
  const { reading, readAt, isOld, isFailed, at: now } = view;
  const { promise, value } = view.countdown;
  const headline = `Promised ${promise.isDeadline ? "within" : "in"} ${value}`;
  return (
    <>
      <h3 className="truncate font-medium" title={headline}>
        {headline}
      </h3>
      <p>
        {promise.summary && (
          <q dir="auto" className="wrap-anywhere">
            {promise.summary}
          </q>
        )}{" "}
        {promise.url && <ResetLink href={promise.url}>View post</ResetLink>}
      </p>
      {(isOld || isFailed) && (
        <output className="flex items-center justify-between gap-2">
          <p className="min-w-0 text-muted-foreground">
            {isOld ? "This reading is old." : "Couldn’t refresh. Showing the last reading."}
          </p>
          {/* After a failure only: the server refuses to read early otherwise. */}
          {isFailed && <Retry store={store} />}
        </output>
      )}
      <dl>
        <Row label={promise.isDeadline ? "Due by" : "Due at"}>
          <Time at={promise.targetAt} now={now} />
        </Row>
        <Row label="Chance in 24h">{Math.round(reading.chance24h)}%</Row>
        <Row label="Chance in 48h">{Math.round(reading.chance48h)}%</Row>
        {reading.lastResetAt !== null && (
          <Row label="Last reset">
            <Time at={reading.lastResetAt} now={now} />
          </Row>
        )}
        <Row label="Read">
          <Time at={readAt} now={now} />
        </Row>
      </dl>
    </>
  );
}

/** What the chip opens above the footer row. It closes when the countdown ends. */
export function createResetDetails(store: ResetStore) {
  return function ResetDetails({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
    const view = useSyncExternalStore(store.subscribe, store.getView, store.getView);
    const isOver = view.status !== "countdown";
    useEffect(() => {
      if (!isOver) return;
      // bb answers `dismiss` by focusing the chip or More, wherever the person is typing. The
      // cleanup runs after that. By now footer-text.ts has moved focus out of these details.
      const focused = document.activeElement;
      dismiss();
      return () => {
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
      };
    }, [isOver, dismiss]);
    if (isOver) return null;
    return (
      <div
        data-usage-bar-details=""
        tabIndex={-1}
        className="flex flex-col gap-2 p-3 text-xs text-popover-foreground outline-none"
      >
        <Reading view={view} store={store} />
        <p className="text-muted-foreground">
          A forecast by a third party for every Codex account, not your own weekly limit.{" "}
          <SourceCredit />
        </p>
      </div>
    );
  };
}
