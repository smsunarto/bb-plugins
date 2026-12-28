import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { lazy, Suspense, useCallback, useState, type ReactNode } from "react";
import { isReadOnlyRefusal, NOT_SAVED_READ_ONLY } from "../shared/block.ts";
import { messageOf } from "./data.ts";
import { putDraft, readDraft, useDraft } from "./drafts.ts";
import { Hint } from "./hint.tsx";
import { Act, Banner, Column, TextSkeleton, TOUCH } from "./page.tsx";

const DiffCard = lazy(() => import("./diff-card.tsx"));

/**
 * What a save did. `value` is what was stored, when that differs from what was sent, such as text
 * that gained a final newline. `error` is shown as is; the edit stays unsaved.
 */
export type SaveOutcome<T> =
  | { outcome: "saved"; value?: T }
  | { outcome: "conflict" }
  | { outcome: "error"; error: string };

export interface Stored<T> {
  value: T;
  /** False for something not created yet, or deleted while it was open. */
  exists: boolean;
}

export interface Editing<T> {
  value: T | undefined;
  stored: Stored<T> | undefined;
  dirty: boolean;
  /** Set while someone else's change and yours differ. */
  conflict: "changed" | "deleted" | null;
  saving: boolean;
  /** The page already says why this value can't be saved. */
  blocked: boolean;
  error: string | null;
  set: (value: T) => void;
  save: () => void;
  discard: () => void;
  /** Saves over what changed elsewhere. */
  overwrite: () => void;
}

/**
 * One page's edit. `save` stores a value and puts what it stored in the query cache before it
 * resolves, so clearing the draft never flashes the older text.
 */
export function useEditing<T>({
  page,
  label,
  stored,
  same,
  save,
  allowed = () => true,
  onSaved,
}: {
  page: string;
  label: string;
  stored: Stored<T> | undefined;
  same: (a: T, b: T) => boolean;
  save: (value: T) => Promise<SaveOutcome<T>>;
  /** False while the page shows what has to change before this value can be saved. */
  allowed?: (value: T) => boolean;
  onSaved?: () => void;
}): Editing<T> {
  const draft = useDraft(page);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = draft?.base as T | undefined;
  const gone = draft?.existed === true && stored?.exists === false;
  const moved =
    draft !== undefined && stored !== undefined && (gone || !same(base as T, stored.value));

  const set = (value: T) => {
    if (stored === undefined) return;
    setError(null);
    const from = draft === undefined ? stored.value : (draft.base as T);
    // Typing back to the saved text leaves nothing to save.
    const existed = draft?.existed ?? stored.exists;
    putDraft(page, same(value, from) && !moved ? undefined : { label, base: from, existed, value });
  };

  const send = async () => {
    const sent = readDraft(page);
    if (sent === undefined || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await save(sent.value as T);
      if (result.outcome === "saved") {
        const now = readDraft(page);
        // Text typed while the save ran is still unsaved, over what was just stored.
        putDraft(
          page,
          now === undefined || now === sent
            ? undefined
            : { ...now, base: result.value ?? sent.value, existed: true },
        );
        onSaved?.();
      } else if (result.outcome === "error") setError(result.error);
    } catch (thrown) {
      setError(isReadOnlyRefusal(thrown) ? NOT_SAVED_READ_ONLY : messageOf(thrown));
    } finally {
      setSaving(false);
    }
  };

  const blocked = draft !== undefined && !allowed(draft.value as T);
  return {
    value: draft === undefined ? stored?.value : (draft.value as T),
    stored,
    dirty: draft !== undefined,
    conflict: !moved ? null : gone ? "deleted" : "changed",
    saving,
    blocked,
    error,
    set,
    save: () => {
      if (!moved && !blocked) void send();
    },
    discard: () => {
      setError(null);
      putDraft(page, undefined);
    },
    overwrite: () => {
      if (draft === undefined || stored === undefined) return;
      putDraft(page, { ...draft, base: stored.value, existed: stored.exists });
      void send();
    },
  };
}

function Changes(props: { path: string; note: string; before: string; after: string }) {
  return (
    <Suspense fallback={<TextSkeleton />}>
      <DiffCard {...props} />
    </Suspense>
  );
}

/**
 * The frame every editor shares: what changed elsewhere, the item, and the Save bar. `text`
 * turns a value into what the diff compares.
 */
export function EditorFrame<T>({
  editing,
  path,
  text,
  notice,
  children,
}: {
  editing: Editing<T>;
  path: string;
  text: (value: T) => string;
  /** Anything to say above the item, such as why it is read-only. */
  notice?: ReactNode;
  children: ReactNode;
}) {
  const { conflict, dirty, stored, value } = editing;
  const [comparing, setComparing] = useState(false);
  const [writing, setWriting] = useState(false);
  const toggle = useCallback(() => setComparing((shown) => !shown), []);
  // A conflict opens on the comparison; otherwise the text shows until the diff is asked for.
  const compare = conflict === null ? comparing && dirty : !writing;
  const answers = (short: boolean) => (
    <>
      <Act
        icon="Trash2"
        variant="destructive"
        className={short ? "flex-1" : undefined}
        disabled={editing.saving}
        onClick={editing.discard}
      >
        Discard mine
      </Act>
      <Act
        icon="ai/save"
        className={short ? "flex-1" : undefined}
        disabled={editing.saving || editing.blocked}
        onClick={editing.overwrite}
      >
        {conflict === "deleted" ? "Save mine again" : short ? "Overwrite" : "Overwrite with mine"}
      </Act>
    </>
  );
  return (
    <>
      <Column className={conflict !== null || compare ? "max-w-[72rem]" : undefined}>
        {conflict !== null && (
          <Banner
            tone="warning"
            actions={<span className="flex gap-2 max-md:hidden">{answers(false)}</span>}
          >
            <p>
              {conflict === "deleted"
                ? "This file was deleted on disk while you edited it."
                : "This file changed on disk after you started editing."}
            </p>
          </Banner>
        )}
        {editing.error !== null && (
          <Banner tone="error">
            <p className="min-w-0 break-words">{editing.error}</p>
          </Banner>
        )}
        {notice}
        {conflict !== null && (
          <ToggleGroup
            type="single"
            size="sm"
            spacing={0}
            aria-label="Show"
            className="w-fit rounded-lg bg-muted p-0.5"
            value={compare ? "compare" : "write"}
            onValueChange={(next) => next !== "" && setWriting(next === "write")}
          >
            <ToggleGroupItem value="write" className="rounded-md px-3">
              Write
            </ToggleGroupItem>
            <ToggleGroupItem value="compare" className="rounded-md px-3">
              Compare
            </ToggleGroupItem>
          </ToggleGroup>
        )}
        {compare && stored !== undefined && value !== undefined ? (
          <Changes
            path={path}
            note={conflict === null ? "Saved, then yours" : "On disk, then yours"}
            before={stored.exists ? text(stored.value) : ""}
            after={text(value)}
          />
        ) : (
          children
        )}
      </Column>
      {conflict !== null ? (
        <Footer className="md:hidden">{answers(true)}</Footer>
      ) : (
        dirty && (
          <Footer>
            <StatusDot tone="primary" />
            <span className="truncate">
              Unsaved<span className="max-md:hidden"> changes</span>
            </span>
            <Hint label={compare ? "Back to the text" : "Show what changed"}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                tone="muted"
                className={TOUCH}
                aria-pressed={compare}
                aria-label="Show what changed"
                onClick={toggle}
              >
                <Icon name="ai/diff" className="size-4" aria-hidden />
              </Button>
            </Hint>
            <span className="flex-1" />
            <Act
              icon="ai/revert"
              variant="ghost"
              disabled={editing.saving}
              onClick={editing.discard}
            >
              Revert
            </Act>
            <Act
              icon="ai/save"
              variant="default"
              disabled={editing.saving || editing.blocked}
              onClick={editing.save}
            >
              {editing.saving ? "Saving…" : "Save"}
            </Act>
          </Footer>
        )
      )}
    </>
  );
}

/** The bar under a page that holds its main action. */
export function Footer({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={`flex min-h-13 shrink-0 items-center gap-2 border-t border-border bg-card px-5 py-2 max-md:min-h-16 max-md:px-4 ${className ?? ""}`}
    >
      {children}
    </div>
  );
}
