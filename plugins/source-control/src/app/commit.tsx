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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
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
  more,
  branches,
  preferred,
  targetHead,
  outcome,
  running,
  busy,
  dispatch,
}: {
  changes: readonly FileChange[];
  /** Uncommitted files past the listed ones, which stay uncommitted. */
  more: number;
  /** The branches a commit may go onto. */
  branches: readonly Branch[];
  /** The thread's own branch, chosen first when it is one of them. */
  preferred: string | null;
  targetHead: string | null;
  outcome?: Outcome | undefined;
  running: ReadonlyMap<string, VcsAction["kind"]>;
  busy: boolean;
  dispatch: Dispatch;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const submitting = useRef(false);
  const id = useId();
  const pending = running.get(UNCOMMITTED) === "commit";
  const { field, opener, form } = useCommitFocus(open, pending, setOpen);
  const fallback = branches.find((branch) => branch.name === preferred) ?? branches[0];
  const branch = branches.find((each) => each.name === chosen) ?? fallback;
  const gate = useHostGate();
  if (!branch || changes.length === 0) return null;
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
        onOpen={() => setOpen(true)}
      />
    );
  const canSend = message.trim() !== "" && !busy && !pending && gate === null;
  const send = async () => {
    if (!canSend || submitting.current) return;
    submitting.current = true;
    const seen: Revision = { head: branch.head, target: targetHead };
    try {
      const result = await dispatch.send(
        {
          kind: "commit",
          branch: branch.name,
          message: message.trim(),
          paths: changes.map((change) => change.path),
        },
        seen,
      );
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
          className="min-h-0 w-full min-w-0 resize-y border-border-hairline bg-background px-2 py-1 text-[12px] leading-normal"
        />
      </Field>
      {branches.length > 1 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] leading-4 text-muted-foreground">
          <span id={`${id}-branch`}>Onto</span>
          <Select value={branch.name} onValueChange={setChosen} disabled={pending}>
            <SelectTrigger
              aria-labelledby={`${id}-branch`}
              data-testid="sc-commit-branch"
              className="max-w-full border-border-hairline bg-background"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {branches.map((each) => (
                <SelectItem key={each.name} value={each.name}>
                  {each.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}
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
