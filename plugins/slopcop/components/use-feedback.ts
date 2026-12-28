import { useCallback, useEffect, useRef, useState } from "react";
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import {
  feedbackContract,
  feedbackSchema,
  findingKey,
  normalizedFeedback,
  type Feedback,
  type FindingFeedback,
  type ReviewDetail,
  type SavedFeedback,
} from "../lib/feedback-contract";

const draftSchema = z.object({ revision: z.number().int().nonnegative(), value: feedbackSchema });
type Draft = z.infer<typeof draftSchema>;
const EMPTY: Feedback = { rating: null, note: "", findings: [] };

function readDraft(key: string): Draft | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : draftSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function storeDraft(key: string, draft: Draft | null) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // Restricted browser storage must not prevent edits or saving to BB.
  }
}

/** The reader is keyed by run. A draft always remembers the server revision
 * it started from, even across a remount or a realtime refresh. */
export function useFeedback({ run, saved, viewer }: ReviewDetail, refresh: () => Promise<void>) {
  const key = `slopcop:feedback:${viewer}:${run.id}`;
  const [draft, setDraft] = useState(() => readDraft(key));
  const [ack, setAck] = useState<SavedFeedback | null>(null);
  const current = ack && ack.revision > saved.revision ? ack : saved;
  const value = draft?.value ?? current.feedback ?? EMPTY;
  const answer = normalizedFeedback(value);
  const dirty = JSON.stringify(answer) !== JSON.stringify(current.feedback);
  const mutation = useRpcMutation({ contract: feedbackContract, method: "saveFeedback" });
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    storeDraft(key, dirty ? draft : null);
  }, [key, draft, dirty]);

  const edit = useCallback(
    (update: (previous: Feedback) => Feedback) => {
      setDraft((prev) => ({
        revision: dirty && prev ? prev.revision : current.revision,
        value: update(prev?.value ?? current.feedback ?? EMPTY),
      }));
    },
    [current, dirty],
  );

  const editFinding = useCallback(
    (item: FindingFeedback) => {
      edit((prev) => ({
        ...prev,
        findings: [...prev.findings.filter((f) => findingKey(f) !== findingKey(item)), item],
      }));
    },
    [edit],
  );

  function reset() {
    mutation.reset();
    setDraft(null);
  }

  async function save(after?: () => void) {
    if (!dirty || mutation.isPending || !draft) return;
    try {
      const result = await mutation.mutate({
        runId: run.id,
        expectedRevision: draft.revision,
        feedback: answer,
      });
      if (!alive.current) {
        // A late acknowledgement must never discard a newer draft.
        if (JSON.stringify(readDraft(key)) === JSON.stringify(draft)) storeDraft(key, null);
        return;
      }
      setAck(result);
      setDraft(null);
      storeDraft(key, null);
      after?.();
    } catch {
      // The mutation exposes its error inline. Reconcile a concurrent edit.
      if (alive.current) void refresh();
    }
  }

  return {
    value,
    edit,
    editFinding,
    reset,
    save,
    dirty,
    saved: current.feedback !== null,
    clearing: answer === null && current.feedback !== null,
    pending: mutation.isPending,
    conflict: dirty && draft !== null && draft.revision !== current.revision,
    error: dirty ? mutation.error : null,
    keepDraft: () => {
      mutation.reset();
      setDraft({ value, revision: current.revision });
    },
  };
}
