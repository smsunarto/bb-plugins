/**
 * The Change's status as boards A and B draw it: the attention chips and the
 * draft toggle. Every value comes from
 * `core/status.ts`, so the tab header, the composer strip and other
 * plugins' rows say the same thing.
 */
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  describeProblem,
  type ForgeAction,
  type ForgeResult,
  type PullRequest,
} from "../core/change.ts";
import type { AttentionChip } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { cx } from "./format.ts";
import { Chevron } from "./page/icons.tsx";

// ── Attention chips (board A list rows) ────────────────────────────────

const CHIP_TEXT: Record<AttentionChip["tone"], string> = {
  neutral: "text-foreground",
  warning: "text-warning",
  error: "text-destructive-text",
  success: "text-success-foreground",
  merged: "text-(--pr-merged)",
};

function ChipIcon({ chip }: { chip: AttentionChip }) {
  if (chip.icon === "dot")
    return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />;
  if (chip.icon === "cross")
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="shrink-0">
        <path
          d="M2.5 2.5L7.5 7.5M7.5 2.5L2.5 7.5"
          fill="none"
          stroke="var(--destructive)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  if (chip.icon === "check")
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="shrink-0">
        <path
          d="M2 5.5L4 7.5L8 3"
          fill="none"
          stroke="var(--success)"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  return null;
}

export const Chips = memo(function Chips({ chips }: { chips: readonly AttentionChip[] }) {
  if (chips.length === 0) return null;
  return (
    <ul
      data-testid="sc-chips"
      aria-label="Needs attention"
      className="m-0 flex min-w-0 list-none flex-wrap items-center gap-2 p-0"
    >
      {chips.map((chip) => (
        <li
          key={chip.id}
          className={cx(
            // A chip that fits on no line by itself shortens its label; one that does not fit after others wraps out of a one-line row whole.
            "flex h-5 max-w-full min-w-0 items-center gap-1 rounded-full border border-solid px-2",
            chip.tone === "error" ? "border-destructive/40" : "border-border",
          )}
        >
          <ChipIcon chip={chip} />
          <span
            className={cx(
              "min-w-0 truncate text-[11px] leading-4 font-medium",
              CHIP_TEXT[chip.tone],
            )}
          >
            {chip.label}
          </span>
        </li>
      ))}
    </ul>
  );
});

// ── Pull request actions ─────────────────────────────────────────────

export type DraftOutcome = { head: string; result: ForgeResult } | null;

/** What the reader is told after Mark ready, Convert to draft, or Close did not simply happen. */
export function draftOutcomeText(outcome: DraftOutcome, pr: PullRequest | null): string | null {
  if (!outcome || !pr || outcome.head !== pr.headRefOid) return null;
  return forgeResultText(outcome.result);
}

/** Why a forge action did not simply happen, or null when it did. */
export function forgeResultText(result: ForgeResult): string | null {
  if (result.status === "conflict") return result.detail;
  if (result.status === "failed")
    return result.problem.kind === "failed"
      ? result.problem.detail
      : describeProblem(result.problem);
  return null;
}

/** Runs a forge state mutation and keeps its latest outcome per head. */
export function useForgeActionOutcome<Input>(
  mutate: (input: Input) => Promise<ForgeResult>,
  singleFlight = false,
) {
  const [outcome, setOutcome] = useState<DraftOutcome>(null);
  const mutateRef = useRef(mutate);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    mutateRef.current = mutate;
  });
  const run = useCallback(
    (head: string, input: Input): Promise<ForgeResult> | undefined => {
      if (singleFlight && inFlight.current) return undefined;
      inFlight.current = true;
      setOutcome(null);
      return mutateRef.current(input).then(
        (result): ForgeResult => {
          inFlight.current = false;
          setOutcome({ head, result });
          return result;
        },
        (error: unknown): ForgeResult => {
          inFlight.current = false;
          const result: ForgeResult = {
            status: "failed",
            problem: {
              kind: "failed",
              site: "GitHub",
              detail: error instanceof Error ? error.message : "The request failed.",
            },
          };
          setOutcome({ head, result });
          return result;
        },
      );
    },
    [singleFlight],
  );
  return { outcome, run };
}

/**
 * Mark ready, Convert to draft, or Close for the thread's open pull request,
 * at the head the reader sees. The answer is kept per head, so it clears
 * once GitHub's new state arrives.
 */
export function usePullRequestActions(threadId: string, pr: PullRequest | null) {
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "forgeAction" });
  const { outcome, run: runForge } = useForgeActionOutcome(mutation.mutate, true);
  const pending = mutation.pendingInputs.some((input) => input.threadId === threadId);
  const actions = useMemo(() => {
    if (!pr || pr.state !== "open") return { toggle: null, close: null };
    const head = pr.headRefOid;
    // Resolves with what the press came to, so a caller can report it even
    // after GitHub's new state has unmounted the control.
    const run = (action: ForgeAction) => (): Promise<ForgeResult> | undefined =>
      runForge(head, { threadId, action, expected: { number: pr.number, head } });
    return {
      toggle: run({ kind: "setDraft", draft: !pr.isDraft }),
      close: run({ kind: "close" }),
    };
  }, [pr, threadId, runForge]);
  return { ...actions, pending, message: draftOutcomeText(outcome, pr) };
}

/** The pull request chip's pill shape, as a Badge and as the menu's Button. */
const CHIP = "h-6 gap-1 rounded-full px-2 [&_svg]:size-3";

/**
 * A pull request's state pill; when actions are available, a dropdown with
 * Mark ready for review or Convert to draft, and Close pull request.
 */
export function PullRequestStateMenu({
  label,
  icon,
  isDraft = false,
  pending = false,
  onToggle = null,
  onClose = null,
  testId,
  toggleTestId,
  triggerClassName,
}: {
  label: string;
  icon?: ReactNode;
  isDraft?: boolean;
  pending?: boolean;
  onToggle?: (() => void) | null;
  onClose?: (() => void) | null;
  testId: string;
  toggleTestId?: string;
  triggerClassName?: string;
}) {
  if (!onToggle && !onClose)
    return (
      <Badge variant="secondary" data-testid={testId} className={CHIP}>
        {icon}
        {label}
      </Badge>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          size="sm"
          data-testid={testId}
          className={cx(CHIP, triggerClassName)}
        >
          {icon}
          {label}
          <Chevron />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {onToggle ? (
          <DropdownMenuItem data-testid={toggleTestId} disabled={pending} onSelect={onToggle}>
            {isDraft ? "Mark ready for review" : "Convert to draft"}
          </DropdownMenuItem>
        ) : null}
        {onClose ? (
          <DropdownMenuItem
            variant="destructive"
            data-testid="sc-close-pr"
            disabled={pending}
            onSelect={onClose}
          >
            Close pull request
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
