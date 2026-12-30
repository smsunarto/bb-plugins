/** What the user sees of crew they stopped: its mark, its Continue, and the strip in its thread. */
import { cn } from "@bb-plugins/ui/utils";
import { useMemo, useState } from "react";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { BannerButton } from "./banner-dismiss.tsx";
import { CREW_TONE, TASK_TONE_CLASS } from "./task-tone.ts";
import { useCaptainKeyedQuery, useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";

/** Whether the user stopped the thread that speaks for a task: it is no longer running. */
export const isStopped = (task: CaptainTaskItem): boolean => task.crew?.state === "stopped";

/** A stop square in a ring, drawn like Tasks' status rings. */
export const StoppedGlyph = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 16 16"
    aria-hidden
    className={cn("shrink-0", TASK_TONE_CLASS[CREW_TONE.stopped], className)}
  >
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <rect x="5.5" y="5.5" width="5" height="5" rx="0.75" fill="currentColor" />
  </svg>
);

/** Continue on a stopped thread, and what came of a press that did not start it, on a line below. */
export function Continue({
  threadId,
  label,
  className,
}: {
  threadId: string;
  /** Names the thread where several could be meant. */ label?: string;
  className?: string;
}) {
  const { mutate } = useCaptainMutation("continueCrew");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const { state } = await mutate({ threadId });
      if (state === "queued")
        setNote({ text: "Queued: it continues as soon as the thread can run", failed: false });
    } catch (failure) {
      setNote({ text: `Couldn’t continue: ${(failure as Error).message}`, failed: true });
    }
    setBusy(false);
  };
  return (
    <>
      <BannerButton
        action
        variant="outline"
        className={cn("shrink-0 px-2.5 text-xs", className)}
        aria-label={label}
        aria-disabled={busy}
        onClick={() => void run()}
      >
        {busy ? "Continuing…" : "Continue"}
      </BannerButton>
      {note === null ? null : (
        <output
          data-captain-prose=""
          className={cn(
            // In front of a row's link, so it can be selected and does not open the thread.
            "relative z-1 block basis-full px-3 pb-2 text-xs break-words",
            note.failed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {note.text}
        </output>
      )}
    </>
  );
}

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
  const note = `${captain} will leave it until you continue`;
  return (
    <section
      aria-label="Stopped"
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-stopped"
    >
      <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 py-1 pe-1 text-xs">
        <StoppedGlyph className="ms-3 size-3.5" />
        <span className="shrink-0 font-medium text-foreground">Stopped</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={note}>
          {note}
        </span>
        <Continue threadId={threadId} />
      </div>
    </section>
  );
}
