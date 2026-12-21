/**
 * Commit from the tab: the uncommitted files the reader sees, onto a branch
 * of the checkout, with their message. The host commits exactly those paths
 * while the branch is still at the head the reader saw; anything else
 * uncommitted stays. Plain git commits onto its checked-out branch only.
 */
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import type { Branch, FileChange, Revision, VcsAction } from "../core/change.ts";
import { useEscapeLayer } from "./escape.ts";
import { useHostGate } from "./host-gate.ts";
import { plural } from "./format.ts";
import { OutcomeLine, UNCOMMITTED, type Dispatch, type Outcome } from "./branch-actions.tsx";
import { CompactButton } from "@bb-plugins/ui/button";
import { Textarea } from "@bb-plugins/ui/textarea";
import { Field, FieldDescription, FieldLabel } from "@bb-plugins/ui/field";
import { COARSE_TARGET_CLASS, Pending, ReasonHint } from "./ui.tsx";

/**
 * Opening moves focus to the message; closing returns it to Commit. Escape
 * inside the form closes it, and the page stays.
 */
function useCommitFocus(open: boolean, pending: boolean, setOpen: (open: boolean) => void) {
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const wasOpen = useRef(false);
  useEscapeLayer(
    form,
    () => {
      if (!pending) setOpen(false);
    },
    { open },
  );
  useEffect(() => {
    if (open) field.current?.focus();
    else if (wasOpen.current) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  return { field, opener, form };
}

export function CommitControl({
  changes,
  commitRevision,
  more,
  branch,
  targetHead,
  outcome,
  running,
  busy,
  dispatch,
}: {
  changes: readonly FileChange[];
  commitRevision?: string | undefined;
  /** Uncommitted files past the listed ones, which stay uncommitted. */
  more: number;
  branch: Branch | null;
  targetHead: string | null;
  outcome?: Outcome | undefined;
  running: ReadonlyMap<string, VcsAction["kind"]>;
  busy: boolean;
  dispatch: Dispatch;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const submitting = useRef(false);
  const opened = useRef<{ branch: string; revision: Revision } | null>(null);
  const id = useId();
  const pending = running.get(UNCOMMITTED) === "commit";
  const { field, opener, form } = useCommitFocus(open, pending, setOpen);
  const gate = useHostGate();
  if (!branch || changes.length === 0) return null;
  const selection = () => ({
    branch: branch.name,
    revision: { head: branch.head, target: targetHead, ...(commitRevision && { commitRevision }) },
  });
  if (!open)
    return (
      <CommitOpener
        opener={opener}
        files={changes.length}
        pending={pending}
        off={busy || gate !== null}
        gate={gate}
        outcome={outcome}
        dispatch={dispatch}
        onOpen={() => {
          opened.current = selection();
          setOpen(true);
        }}
      />
    );
  const canSend = message.trim() !== "" && !busy && !pending && gate === null;
  const send = async () => {
    if (!canSend || submitting.current) return;
    submitting.current = true;
    const seen = opened.current ?? selection();
    try {
      const result = await dispatch.send(
        {
          kind: "commit",
          branch: seen.branch,
          message: message.trim(),
          paths: changes.map((change) => change.path),
        },
        seen.revision,
      );
      // A conflict asks for a fresh review. A deliberate retry uses the
      // refreshed selection and keeps the message the reader just wrote.
      if (result?.status === "conflict") opened.current = null;
      if (result?.status === "done") {
        setOpen(false);
        setMessage("");
      }
    } finally {
      submitting.current = false;
    }
  };
  return (
    <form
      ref={form}
      className="flex min-w-0 flex-col gap-2 border-t border-border-hairline px-3 py-2"
      aria-label="Commit uncommitted changes"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) void send();
      }}
    >
      <Field className="gap-2">
        <FieldLabel htmlFor={`${id}-message`}>Commit message</FieldLabel>
        <Textarea
          id={`${id}-message`}
          data-testid="sc-commit-message"
          ref={field}
          rows={3}
          value={message}
          readOnly={pending}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (
              (event.metaKey || event.ctrlKey) &&
              event.key === "Enter" &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (canSend) void send();
            }
          }}
          className="min-h-0 w-full min-w-0 resize-y border-border-hairline bg-background px-2 py-1 text-xs leading-normal"
        />
      </Field>
      <FieldDescription className="m-0">
        Commits the {plural(changes.length, "file")} listed onto{" "}
        <span className="font-mono text-foreground">{branch.name}</span>
        {more > 0 ? `; ${plural(more, "more file")} stay uncommitted.` : "."}
      </FieldDescription>
      <OutcomeLine outcome={outcome} scope={UNCOMMITTED} dispatch={dispatch} />
      <div className="flex min-w-0 flex-wrap justify-end gap-2">
        <CompactButton
          size="sm"
          type="button"
          variant="outline"
          className={COARSE_TARGET_CLASS}
          disabled={pending}
          onClick={() => setOpen(false)}
        >
          Cancel
        </CompactButton>
        <ReasonHint reason={gate}>
          <CompactButton
            size="sm"
            type="submit"
            variant="default"
            className={COARSE_TARGET_CLASS}
            data-host-bound="commit"
            data-testid="sc-commit-confirm"
            disabled={!canSend}
          >
            <Pending pending={pending} />
            {pending ? "Committing…" : "Commit"}
          </CompactButton>
        </ReasonHint>
      </div>
    </form>
  );
}

/** Commit, closed: the button that opens the form. */
function CommitOpener({
  opener,
  files,
  pending,
  off,
  gate,
  outcome,
  dispatch,
  onOpen,
}: {
  opener: RefObject<HTMLButtonElement | null>;
  files: number;
  pending: boolean;
  off: boolean;
  gate: string | null;
  outcome?: Outcome | undefined;
  dispatch: Dispatch;
  onOpen: () => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2 border-t border-border-hairline px-3 py-2">
      <div className="flex min-w-0">
        <ReasonHint reason={gate}>
          <CompactButton
            size="sm"
            variant="outline"
            ref={opener}
            disabled={off}
            className={COARSE_TARGET_CLASS}
            data-host-bound="commit"
            data-testid="sc-commit-open"
            aria-label={`Commit ${plural(files, "file")}`}
            onClick={onOpen}
          >
            <Pending pending={pending} icon="Check" />
            Commit
          </CompactButton>
        </ReasonHint>
      </div>
      <OutcomeLine outcome={outcome} scope={UNCOMMITTED} dispatch={dispatch} />
    </div>
  );
}
