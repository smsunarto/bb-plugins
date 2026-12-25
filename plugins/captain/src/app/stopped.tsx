/** What the user sees of crew they stopped: its mark, its Continue, and the strip in its thread. */
import { cn } from "@bb-plugins/ui/utils";
import { useMemo, useState } from "react";
import { BannerButton } from "./banner-dismiss.tsx";
import { TOUCH_ROW } from "./banner-tokens.ts";
import { useCaptainKeyedQuery, useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";

/** A stop square in a ring, drawn like Tasks' status rings. */
export const StoppedGlyph = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 16 16" aria-hidden className={cn("shrink-0 text-muted-foreground", className)}>
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <rect x="5.5" y="5.5" width="5" height="5" rx="0.75" fill="currentColor" />
  </svg>
);

/** One press at a time, and busy until the thread reads as running, which takes this away. */
export function useContinue(threadId: string) {
  const { mutate } = useCaptainMutation("continueCrew");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    mutate({ threadId }).catch((failure: Error) => {
      setBusy(false);
      setError(`Couldn’t continue: ${failure.message}`);
    });
  };
  return { busy, error, run };
}

export const ContinueButton = (props: {
  busy: boolean;
  run: () => void;
  /** Names the thread where several could be meant. */
  label?: string;
}) => (
  <BannerButton
    action
    variant="outline"
    className="shrink-0 px-2.5"
    aria-label={props.label}
    aria-disabled={props.busy}
    onClick={props.run}
  >
    {props.busy ? "Continuing…" : "Continue"}
  </BannerButton>
);

/** Why a Continue failed. A message, so it wraps. */
export const ContinueError = ({ error }: { error: string | null }) =>
  error === null ? null : (
    <output className="block basis-full px-3 pb-2 text-xs break-words text-destructive">
      {error}
    </output>
  );

/** Above a stopped crew thread's message box; nothing on any other thread. */
export function StoppedStrip({ threadId }: { threadId: string }) {
  const keys = useMemo(() => [threadId], [threadId]);
  const captainId = useCaptainKeyedQuery("crewOf", keys).data?.[threadId];
  return captainId ? <CrewStrip captainId={captainId} threadId={threadId} /> : null;
}

function CrewStrip({ captainId, threadId }: { captainId: string; threadId: string }) {
  const input = useMemo(() => ({ captainId }), [captainId]);
  const roster = useCaptainQuery("crewRoster", input).data;
  const stopped = roster?.members.some((m) => m.threadId === threadId && m.state === "stopped");
  return stopped ? <Strip captain={roster!.captain.name} threadId={threadId} /> : null;
}

function Strip({ captain, threadId }: { captain: string; threadId: string }) {
  const { busy, error, run } = useContinue(threadId);
  const note = `${captain} will leave it until you continue`;
  return (
    <section
      aria-label="Stopped"
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-stopped"
    >
      <div className={cn("flex min-h-8 min-w-0 items-center gap-2 ps-3 pe-1 text-xs", TOUCH_ROW)}>
        <StoppedGlyph className="size-3.5" />
        <span className="shrink-0 font-medium text-foreground">Stopped</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={note}>
          {note}
        </span>
        <ContinueButton busy={busy} run={run} />
      </div>
      <ContinueError error={error} />
    </section>
  );
}
