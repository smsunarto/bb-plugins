/** One line above a thread's composer: what its advisor is doing, or how its last review ended. */
import {
  experimental_Icon as Icon,
  experimental_useAppPanel as useAppPanel,
  useComposer,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Spinner } from "@bb-plugins/ui/spinner";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useEffect, useState, type ReactNode } from "react";
import type { Advisor } from "../shared/contract.ts";
import { ADVISOR_ICON, ADVISOR_TAB } from "./tab.ts";
import { useAdvisor } from "./use-advisor.ts";

const MINUTE = 60_000;

/** "now", "5m ago", "2h ago", "3d ago". */
export function ago(time: number, now: number): string {
  const minutes = Math.floor((now - time) / MINUTE);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
}

/** The time, read again each minute while the page is in view. */
function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(Date.now());
    };
    const timer = setInterval(tick, MINUTE);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return now;
}

const icon = (name: string, className = "text-muted-foreground") => (
  <Icon name={name} className={cn("size-3.5 shrink-0", className)} aria-hidden />
);

function describe(status: Advisor["status"]): { icon: ReactNode; text: string } {
  switch (status.state) {
    case "reviewing":
      return { icon: <Spinner className="text-muted-foreground" />, text: "Reviewing…" };
    case "needs-approval":
      return { icon: icon("AlertCircle", "text-warning"), text: "Needs your approval" };
    case "approved":
      return { icon: icon("CircleCheck"), text: "Approved" };
    case "advised":
      return { icon: icon(ADVISOR_ICON), text: status.summary ?? "Gave its advice" };
    case "failed":
      return { icon: icon("AlertTriangle"), text: `Couldn’t review: ${status.reason}` };
  }
}

/** Nothing until the thread's agent first consults its advisor; bb then hides the card. */
export function AdvisorBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <ThreadAdvisor threadId={scope.threadId} /> : null;
}

function ThreadAdvisor({ threadId }: { threadId: string }) {
  const { advisor } = useAdvisor(threadId);
  return advisor ? <Line status={advisor.status} /> : null;
}

function Line({ status }: { status: Advisor["status"] }) {
  const panel = useAppPanel();
  const now = useNow();
  const look = describe(status);
  return (
    <div data-bb-plugin="scott-advisor" className="flex min-h-8 min-w-0 items-center p-1">
      <Button
        variant="ghost"
        size="xs"
        className={cn(
          surface.bannerHover,
          "min-w-0 flex-1 justify-start gap-1.5 border-0 px-2 font-normal max-md:h-11 pointer-coarse:h-11",
        )}
        onClick={() => panel.toggleTab({ tab: ADVISOR_TAB })}
      >
        {look.icon}
        <span className="shrink-0 font-medium text-foreground">Advisor</span>
        <span className="min-w-0 flex-1 truncate text-left text-muted-foreground" title={look.text}>
          {look.text}
        </span>
        {"finishedAt" in status ? (
          <time
            dateTime={new Date(status.finishedAt).toISOString()}
            title={new Date(status.finishedAt).toLocaleString()}
            className="shrink-0 text-muted-foreground tabular-nums"
          >
            {ago(status.finishedAt, now)}
          </time>
        ) : null}
        {icon("ChevronRight")}
      </Button>
    </div>
  );
}
