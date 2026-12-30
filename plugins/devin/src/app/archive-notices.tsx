import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_useRpcMutation as useWrite,
  experimental_useThread as useThread,
} from "@get-bb/plugin-sdk/app";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@bb-plugins/ui/alert-dialog";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { toast } from "sonner";
import { cloudContract as contract, type Notice } from "../shared/cloud.ts";
import { HIT, useCloudStatus } from "./cloud.tsx";

const SLEEP_WARNING = "Archiving puts this job and all running children to sleep.";
const TITLES = {
  waiting: "Pending · Devin archive",
  sending: "Pending · Devin archive",
  uncertain: "Pending · Checking Devin archive",
  failed: "Devin archive failed",
  conflict: "Devin session changed",
} satisfies Record<Notice["phase"], string>;

// BB renders the action in its own button, outside the plugin mount.
function ActionLabel({ text }: { text: string }) {
  return (
    <span {...usePortalScopeProps()}>
      <span className={`${HIT} inline-flex items-center justify-center whitespace-nowrap`}>
        {text}
      </span>
    </span>
  );
}

function ArchiveNotice({ notice, serverTime }: { notice: Notice; serverTime: number }) {
  const { operationId, threadId, phase, deadline, error } = notice;
  // BB always closes a secondary action, even if its RPC fails. A new ID
  // keeps that exit animation from reclaiming the recovered notice.
  const [failedDismissals, setFailedDismissals] = useState(0);
  const id = `devin-archive-${operationId}-${failedDismissals}`;
  const { thread } = useThread(threadId);
  const name = thread?.title || threadId;
  const { mutate, isPending } = useWrite({ contract, method: "resolveArchive" });
  const [confirm, setConfirm] = useState(false);
  const [resolved, setResolved] = useState(false);
  const busy = useRef(false);

  // The server's clock may differ from this device's. A status refresh must
  // never extend Undo, even if the browser pauses Sonner's timer on hover.
  const [until] = useState(() => Date.now() + deadline - serverTime);
  const [expired, setExpired] = useState(serverTime >= deadline);
  const waiting = phase === "waiting" && !expired && serverTime < deadline;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [until, waiting]);

  const resolve = useCallback(
    async (action: "undo" | "dismiss" | "retry") => {
      if (busy.current) return;
      if (action === "undo" && Date.now() >= until) {
        setExpired(true);
        return;
      }
      busy.current = true;
      try {
        await mutate({ operationId, action });
        setResolved(true);
        toast.dismiss(id);
      } catch {
        busy.current = false;
        if (action === "dismiss" && phase === "failed") setFailedDismissals((n) => n + 1);
        toast.error(
          action === "undo"
            ? "Couldn’t undo. Check the archive in Devin."
            : "Couldn’t update the Devin archive",
        );
      }
    },
    [id, mutate, operationId, phase, until],
  );

  // Update a notice in place. Dismissing it on each refresh races Sonner's
  // exit animation and can remove the next action for this same operation.
  useEffect(
    () => () => {
      toast.dismiss(id);
    },
    [id],
  );
  useEffect(() => {
    if (resolved) return;
    const conflict = phase === "conflict";
    const failed = phase === "failed";
    const label = waiting ? "Undo" : failed ? "Retry" : conflict ? "Review" : null;
    // Loading notices are transient in BB. A completed or undone archive
    // should not leave a "Pending" record in the notification center.
    const show = failed || conflict ? toast.message : toast.loading;
    show(TITLES[phase], {
      id,
      description: (
        <span title={name}>{[notice.notice, error, name].filter(Boolean).join(" ")}</span>
      ),
      duration: Infinity,
      dismissible: false,
      action:
        label && !isPending
          ? {
              label: <ActionLabel text={label} />,
              onClick(event) {
                // BB dismisses primary actions by default. Keep Review reachable on
                // Escape, and keep failed writes recoverable until the server answers.
                event.preventDefault();
                if (conflict) setConfirm(true);
                else void resolve(waiting ? "undo" : "retry");
              },
            }
          : undefined,
      cancel:
        failed && !isPending
          ? {
              label: <ActionLabel text="Dismiss" />,
              onClick: () => void resolve("dismiss"),
            }
          : undefined,
    });
  }, [id, phase, waiting, name, error, notice.notice, resolve, resolved, isPending]);

  if (phase !== "conflict" || !confirm || resolved) return null;
  return (
    <AlertDialog open onOpenChange={setConfirm}>
      <AlertDialogContent>
        <AlertDialogHeader className="min-w-0">
          <AlertDialogTitle>Settle the changed session?</AlertDialogTitle>
          <AlertDialogDescription>
            {error ?? "This session or its children changed."} {SLEEP_WARNING}
          </AlertDialogDescription>
          <span className="min-w-0 truncate text-sm" title={name}>
            {name}
          </span>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel
            className={HIT}
            disabled={isPending}
            onClick={() => void resolve("dismiss")}
          >
            Keep open
          </AlertDialogCancel>
          <AlertDialogAction
            className={HIT}
            disabled={isPending}
            onClick={() => void resolve("retry")}
          >
            Settle again
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ArchiveNotices() {
  const { data } = useCloudStatus();
  if (!data?.notices.length) return null;
  return data.notices.map((notice) => (
    <ArchiveNotice key={notice.operationId} notice={notice} serverTime={data.serverTime} />
  ));
}
