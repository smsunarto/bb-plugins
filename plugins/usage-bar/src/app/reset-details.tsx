import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { type ExperimentalSidebarFooterDisclosureProps, UrlLink } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import type { ResetStore, ResetView } from "./reset-store.ts";

const SITE = "https://codex-reset.com/";
/** On a touch phone a link is 44px tall on a line of its own, so it opens no gap inside a sentence. */
const LINK =
  "whitespace-nowrap rounded-sm text-sidebar-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring max-md:pointer-coarse:flex max-md:pointer-coarse:w-fit max-md:pointer-coarse:h-11 max-md:pointer-coarse:items-center";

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

type Ready = Extract<ResetView, { status: "ready" }>;

function headline({ chip, reading }: Ready): string {
  if (chip.kind === "due") return "Due, not confirmed yet";
  if (chip.kind === "confirmed") return `Codex reset ${chip.value}`;
  if (chip.kind === "chance") return "No reset time announced";
  return `Promised ${reading.promise?.isDeadline ? "within" : "in"} ${chip.value}`;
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
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0 max-md:pointer-coarse:h-11"
      disabled={isReading}
      onClick={() => {
        setReading(true);
        void store.retry().finally(() => setReading(false));
      }}
    >
      {isReading ? "Reading…" : "Retry"}
    </Button>
  );
}

/** Retry is offered after a failure only: the server refuses to read early otherwise. */
function Notice(props: { children: ReactNode; store: ResetStore; canRetry: boolean }) {
  return (
    <output className="flex items-center justify-between gap-2">
      <p className="min-w-0 text-muted-foreground">{props.children}</p>
      {props.canRetry && <Retry store={props.store} />}
    </output>
  );
}

function Reading({ view, store }: { view: Ready; store: ResetStore }) {
  const { reading, readAt, isOld, isFailed, at: now } = view;
  const { promise } = reading;
  return (
    <>
      <h3 className="truncate font-medium" title={headline(view)}>
        {headline(view)}
      </h3>
      {promise && (
        <p>
          <q className="wrap-anywhere">{promise.summary}</q>{" "}
          {promise.url && (
            <UrlLink href={promise.url} className={LINK}>
              View post
            </UrlLink>
          )}
        </p>
      )}
      {(isOld || isFailed) && (
        <Notice store={store} canRetry={isFailed}>
          {isOld ? "This reading is old." : "Couldn’t refresh. Showing the last reading."}
        </Notice>
      )}
      <dl>
        {promise?.targetAt != null && (
          <Row label={promise.isDeadline ? "Due by" : "Due at"}>
            <Time at={promise.targetAt} now={now} />
          </Row>
        )}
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

/** What the chip opens above the footer row. */
export function createResetDetails(store: ResetStore) {
  return function ResetDetails({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
    const view = useSyncExternalStore(store.subscribe, store.getView, store.getView);
    const isOff = view.status === "off";
    useEffect(() => {
      if (isOff) dismiss();
    }, [isOff, dismiss]);
    if (isOff) return null;
    return (
      <div className="flex flex-col gap-2 p-3 text-xs text-sidebar-foreground">
        {view.status === "ready" ? (
          <Reading view={view} store={store} />
        ) : view.status === "unread" ? (
          <Notice store={store} canRetry>
            Couldn’t read the forecast.
          </Notice>
        ) : (
          <output aria-label="Loading the Codex reset forecast" className="flex flex-col">
            <Skeleton className="mb-2 h-4 w-40" />
            {["target", "24h", "48h", "last"].map((row) => (
              <div key={row} className="flex h-6 items-center justify-between">
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-3 w-12" />
              </div>
            ))}
          </output>
        )}
        <p className="text-muted-foreground">
          A forecast by a third party for every Codex account, not your own weekly limit.{" "}
          <span className="max-md:pointer-coarse:flex max-md:pointer-coarse:items-center max-md:pointer-coarse:gap-1">
            Data:{" "}
            <UrlLink href={SITE} className={LINK}>
              codex-reset.com
            </UrlLink>
          </span>
        </p>
      </div>
    );
  };
}
