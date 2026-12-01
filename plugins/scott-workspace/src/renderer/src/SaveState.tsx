// Under the title and the description on the task page: what happened to a save that hasn't reached the server.
// Nothing shows while a save is waiting or in flight; a failed one says why and offers Retry, and a draft found after
// the field changed elsewhere asks which to keep.
import type { ReactElement } from "react";
import { useT } from "../../shared/i18n/react";
import { discard, keepMine, retryField, useDraft, type Field } from "./saver";

export function SaveState({
  id,
  field,
  current,
  onTheirs,
}: {
  id: string;
  field: Field;
  /** What the task holds now, which Keep mine writes over. */
  current: string;
  /** Called after Use theirs drops the draft, so the field can show `current`. */
  onTheirs?: () => void;
}): ReactElement | null {
  const t = useT();
  const d = useDraft(id, field);
  if (!d || (!d.failed && !d.conflict)) return null;
  const what = t(field === "title" ? "tasks.save.title" : "tasks.save.notes");
  return (
    <div className="save-state" role="alert">
      <span className="save-msg">
        {d.conflict
          ? t("tasks.save.conflict", { what })
          : t("tasks.save.failed", { what, error: d.failed ?? "" })}
      </span>
      {d.conflict ? (
        <>
          <button type="button" className="btn" onClick={() => keepMine(id, field, current)}>
            {t("tasks.save.keepMine")}
          </button>
          <button
            type="button"
            className="btn ghost"
            onClick={() => {
              discard(id, field);
              onTheirs?.();
            }}
          >
            {t("tasks.save.useTheirs")}
          </button>
        </>
      ) : (
        <button type="button" className="btn" onClick={() => retryField(id, field)}>
          {t("tasks.save.retry")}
        </button>
      )}
    </div>
  );
}
