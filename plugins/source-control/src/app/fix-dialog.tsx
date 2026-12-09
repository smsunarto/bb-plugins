/**
 * Fix checks: a new-thread composer, pre-filled with a prompt that carries
 * the failing checks' logs. Nothing runs until the reader sends it, so they
 * can edit the prompt and pick the project, agent and environment first.
 * Ported from code-review (`src/app/fix-dialog.tsx`).
 */
import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import type { CheckRow } from "../core/change.ts";
import { checkId, checkNames } from "../core/fix-checks.ts";
import type { ChangeKey } from "../core/ids.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { useEscapeLayer, useFocusContainment } from "./escape.ts";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { useResponsiveOverlayBehavior } from "@bb-plugins/ui/responsive-overlay";
import { cx } from "./format.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { FieldError } from "@bb-plugins/ui/field";
import { COARSE_TARGET_CLASS } from "./ui.tsx";

export type FixTarget = { changeKey: ChangeKey; head: string; checks: CheckRow[] };

/**
 * Where the composer keeps an unsent fix. The composer only seeds an empty
 * draft, so a draft kept for other checks, or for an older push, would
 * otherwise hide the prompt for the checks failing now.
 */
export function fixDraftKey(target: FixTarget) {
  const ids = target.checks.map(checkId).toSorted().join(",");
  return `source-control-fix:${target.changeKey}@${target.head}:${ids}`;
}

function FixComposer({ target, onClose }: { target: FixTarget; onClose: () => void }) {
  const navigate = useBbNavigate();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const prompt = useRpcQuery({
    contract: sourceControlContract,
    method: "fixChecksPrompt",
    input: { key: target.changeKey, head: target.head, checks: target.checks.map(checkId) },
  });
  const start = useRpcMutation({ contract: sourceControlContract, method: "startFix" });
  const [failure, setFailure] = useState<string | null>(null);
  const answer = prompt.data;
  if (!answer)
    return prompt.error ? (
      <Alert variant="destructive" className="flex min-w-0 flex-wrap items-center gap-2">
        <AlertDescription className="min-w-0 flex-1">
          Could not prepare the fix. {prompt.error.message}
        </AlertDescription>
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          disabled={prompt.isFetching}
          onClick={() => void prompt.refetch()}
        >
          {prompt.isFetching ? "Trying…" : "Try again"}
        </CompactButton>
      </Alert>
    ) : (
      <output className="flex flex-col gap-2 text-[12px] leading-4" aria-busy="true">
        <span className="flex items-center gap-1 text-muted-foreground">
          <Spinner className="size-3" />
          Fetching the failing logs…
        </span>
        <Skeleton className="h-64 w-full" />
      </output>
    );
  if (!answer.ok)
    return (
      <Alert variant="destructive" className="flex min-w-0 flex-wrap items-center gap-2">
        <AlertDescription className="min-w-0 flex-1">{answer.message}</AlertDescription>
        <CompactButton
          size="sm"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          disabled={prompt.isFetching}
          onClick={() => void prompt.refetch()}
        >
          {prompt.isFetching ? "Trying…" : "Try again"}
        </CompactButton>
      </Alert>
    );
  const submit = async (request: NewThreadRequest) => {
    setFailure(null);
    let result;
    try {
      result = await start.mutate({
        key: target.changeKey,
        head: target.head,
        request: { ...request },
      });
    } catch (error) {
      result = {
        ok: false as const,
        message: error instanceof Error ? error.message : "The thread did not start.",
      };
    }
    if (!mounted.current) return;
    if (!result.ok) {
      setFailure(result.message);
      // Thrown so the composer keeps the draft.
      throw new Error(result.message);
    }
    onClose();
    navigate.toThread(result.threadId);
  };
  return (
    // Natural height: the composer sizes its own editor.
    <div
      aria-busy={start.isPending}
      className={cx("flex shrink-0 flex-col gap-2", start.isPending && "opacity-70")}
    >
      {failure ? <FieldError>{failure}</FieldError> : null}
      <NewThreadComposer
        {...(answer.projectId ? { defaultProjectId: answer.projectId } : {})}
        {...(answer.environment ? { defaultEnvironment: answer.environment } : {})}
        initialPrompt={answer.prompt}
        draftKey={fixDraftKey(target)}
        layout="contained"
        focusRequest={1}
        onSubmit={submit}
      />
    </div>
  );
}

/**
 * The dialog, opened on the checks the reader picked. Not modal: the
 * composer's pickers open outside it, and a modal one would keep them under
 * it. So a click outside does not close it, Tab stays inside it, and Escape
 * goes through escape.ts, which leaves it to an open picker first. Escape or
 * Close closes it, and focus returns to what opened it.
 */
export function FixDialog({ target, onClose }: { target: FixTarget; onClose: () => void }) {
  const node = useRef<HTMLDivElement>(null);
  useEscapeLayer(node, onClose, { modal: true });
  useFocusContainment(node);
  const scopeProps = usePortalScopeProps();
  // On a phone the shared Dialog is a drawer with its own scrim and no Radix root to portal from.
  const sheet = useResponsiveOverlayBehavior().presentation === "drawer";
  return (
    <Dialog
      modal={false}
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {/* Radix draws no overlay for a non-modal dialog, so dim the page here. */}
      {sheet ? null : (
        <DialogPrimitive.Portal>
          <div aria-hidden {...scopeProps} className="fixed inset-0 z-50 bg-black/40" />
        </DialogPrimitive.Portal>
      )}
      <DialogContent
        ref={node}
        aria-modal="true"
        data-testid="sc-fix-dialog"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        // The composer takes focus itself once its prompt is ready.
        onOpenAutoFocus={(event) => event.preventDefault()}
        // Scrolls as a whole: bb caps the composer's editor against the viewport, not this dialog.
        className={
          sheet
            ? "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            : "max-h-[calc(100%-2rem)] w-[720px] max-w-[calc(100%-2rem)] overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        }
      >
        <DialogHeader>
          <DialogTitle>Fix failing checks</DialogTitle>
          <DialogDescription>
            The prompt carries the failing logs of {checkNames(target.checks)}. Review or edit it,
            then send it to start a thread.
          </DialogDescription>
        </DialogHeader>
        <FixComposer target={target} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}
