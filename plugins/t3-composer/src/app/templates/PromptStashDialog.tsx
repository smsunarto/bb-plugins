import { useState, type UIEvent } from "react";
import {
  experimental_useActiveComposer as useActiveComposer,
  experimental_useRpcQuery as useRpcQuery,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@bb-plugins/ui/dialog";
import { Input } from "@bb-plugins/ui/input";
import { Textarea } from "@bb-plugins/ui/textarea";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { isDraftEmpty } from "../../core/draft";
import { currentPlatform } from "../model-picker/model-shortcuts";
import { templateContract } from "../../contract/templates";
import { restorePromptStash, saveDraftAsTemplate } from "./draft-templates";
import { hasExpiredAttachments, type PromptStashEntry } from "../../core/templates";
import { useTemplateChange } from "./useTemplateChange";

const touch = "max-md:min-h-11 pointer-coarse:min-h-11 whitespace-nowrap";
const scroll = "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
const PLACEHOLDER_WIDTHS = ["w-1/2", "w-2/3", "w-2/5", "w-3/5", "w-1/3"];

export default function PromptStashDialog({
  open,
  composer,
  onOpenChange,
  retryMigration,
  isMigrating,
}: {
  open: boolean;
  composer: PluginComposerApi | null;
  onOpenChange: (open: boolean) => void;
  /** Set while drafts saved on this device could not be imported. */
  retryMigration?: (() => void) | undefined;
  isMigrating: boolean;
}) {
  const active = useActiveComposer();
  const target = composer ?? active;
  const query = useRpcQuery({ contract: templateContract, method: "templates", input: null });
  const { mutate } = useTemplateChange();
  /** An open composer saves with its own request, so this hook's `isPending` would miss it. */
  const [isSaving, setIsSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<PromptStashEntry | null>(null);

  const matches = query.data?.filter((e) =>
    e.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  function edit(entry: PromptStashEntry | null) {
    setEditing(entry);

    setNotice("");
  }
  async function saveDraft(from: PluginComposerApi) {
    setIsSaving(true);
    const isSaved = await saveDraftAsTemplate({ composer: from, mutate, showError: setNotice });
    setIsSaving(false);
    if (isSaved) onOpenChange(false);
  }
  const shortcut = currentPlatform() === "mac" ? "⌘S" : "Ctrl+S";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-t3-prompt-stash-dialog=""
        className="flex h-[min(26rem,80dvh)] max-w-lg flex-col gap-3 overflow-hidden p-4"
      >
        <DialogTitle className="truncate pr-10 text-sm font-medium">
          {editing ? "Edit template" : "Prompt templates"}
        </DialogTitle>
        <DialogDescription className="sr-only">
          Save a draft or insert a reusable prompt.
        </DialogDescription>
        {notice && (
          <p role="alert" className="text-sm text-destructive">
            {notice}
          </p>
        )}
        {editing ? (
          <TemplateEditor
            initial={editing}
            setNotice={setNotice}
            onCancel={() => edit(null)}
            onDone={() => {
              edit(null);
              setSearch("");
            }}
          />
        ) : (
          <>
            <Input
              type="search"
              className={touch}
              aria-label="Search templates"
              placeholder="Search templates…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {retryMigration && (
              <RetryButton
                isTrying={isMigrating}
                onRetry={retryMigration}
                label="Retry importing saved drafts"
                tryingLabel="Importing saved drafts…"
              />
            )}
            {query.data && query.error && (
              <RetryButton
                isTrying={query.isFetching}
                onRetry={query.refetch}
                label="Refresh failed · Retry"
                tryingLabel="Refreshing…"
              />
            )}
            <div className="relative min-h-0 flex-1">
              <div onScroll={showPosition} className={scroll + " h-full"}>
                {!matches && <MissingTemplates query={query} />}
                {matches?.length === 0 && (
                  <p className="flex h-full items-center justify-center text-sm text-muted-foreground">
                    {search ? "No matching templates" : "No prompt templates yet"}
                  </p>
                )}
                {matches?.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex min-w-0 items-center rounded-md transition-colors hover:bg-accent"
                  >
                    <Button
                      variant="ghost"
                      className={touch + " min-w-0 flex-1 justify-start px-2"}
                      disabled={!target}
                      onClick={() => {
                        if (target && restorePromptStash(target, entry, setNotice))
                          onOpenChange(false);
                      }}
                    >
                      <span title={entry.title} className="truncate">
                        {entry.title}
                      </span>
                      {entry.attachments.length > 0 && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {hasExpiredAttachments(entry)
                            ? "Check files"
                            : entry.attachments.length === 1
                              ? "1 file"
                              : entry.attachments.length + " files"}
                        </span>
                      )}
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="shrink-0 max-md:size-11 pointer-coarse:size-11"
                      aria-label={"Edit " + entry.title}
                      onClick={() => edit(entry)}
                    >
                      <Icon name="Edit" className="size-4" />
                    </Button>
                  </div>
                ))}
              </div>
              <Position />
            </div>
            <div className="flex items-center justify-between gap-2">
              <span
                className="min-w-0 truncate text-xs text-muted-foreground"
                title={shortcut + " to save a draft"}
              >
                {shortcut} to save a draft
              </span>
              <Button
                variant="secondary"
                className={touch}
                disabled={!target || isDraftEmpty(target.draft) || isSaving}
                onClick={() => target && void saveDraft(target)}
              >
                Save draft
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The list before its first answer. */
function MissingTemplates({
  query,
}: {
  query: { error: unknown; isFetching: boolean; refetch: () => void };
}) {
  if (query.error && !query.isFetching) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
        <p>Could not load templates</p>
        <RetryButton onRetry={query.refetch} label="Retry" />
      </div>
    );
  }
  return PLACEHOLDER_WIDTHS.map((width) => (
    <div
      key={width}
      className="flex h-9 items-center justify-between px-2.5 max-md:h-11 pointer-coarse:h-11"
    >
      <Skeleton className={"h-4 " + width} />
      <Skeleton className="size-4" />
    </div>
  ));
}

function RetryButton({
  isTrying = false,
  onRetry,
  label,
  tryingLabel,
}: {
  isTrying?: boolean;
  onRetry: () => void;
  label: string;
  tryingLabel?: string;
}) {
  const shown = (isTrying && tryingLabel) || label;
  return (
    <Button
      variant="secondary"
      className={touch}
      aria-busy={isTrying}
      onClick={() => {
        if (!isTrying) onRetry();
      }}
    >
      {isTrying && <Spinner className="size-3.5" />}
      <span title={shown} className="truncate">
        {shown}
      </span>
    </Button>
  );
}

function TemplateEditor({
  initial,
  setNotice,
  onCancel,
  onDone,
}: {
  initial: PromptStashEntry;
  setNotice: (message: string) => void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [editing, setEditing] = useState(initial);
  const [confirm, setConfirm] = useState(false);
  const { mutate, isPending } = useTemplateChange();
  async function submit() {
    const { id, revision, title, text } = editing;
    try {
      await mutate(
        confirm ? { type: "delete", id, revision } : { type: "edit", id, revision, title, text },
      );
      onDone();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update template.");
    }
  }
  return (
    <>
      <Input
        aria-label="Title"
        title={editing.title}
        className={touch}
        value={editing.title}
        disabled={confirm || isPending}
        onChange={(e) => setEditing({ ...editing, title: e.target.value })}
      />
      <div className="relative min-h-0 flex-1">
        <Textarea
          onScroll={showPosition}
          aria-label="Prompt text"
          className={scroll + " h-full min-h-0 resize-none"}
          value={editing.text}
          disabled={confirm || isPending}
          onChange={(e) => setEditing({ ...editing, text: e.target.value })}
        />
        <Position />
      </div>
      <div className="flex items-center gap-2">
        {confirm ? (
          <span className="min-w-0 truncate text-sm">Delete template?</span>
        ) : (
          <Button
            variant="ghost"
            className={touch}
            disabled={isPending}
            onClick={() => setConfirm(true)}
          >
            Delete
          </Button>
        )}
        <div className="flex-1" />
        <Button
          variant="ghost"
          className={touch}
          disabled={isPending}
          onClick={() => (confirm ? setConfirm(false) : onCancel())}
        >
          Cancel
        </Button>
        <Button
          className={touch}
          disabled={
            isPending ||
            (!confirm &&
              (!editing.title.trim() || (!editing.text.trim() && !editing.attachments.length)))
          }
          onClick={() => void submit()}
        >
          {confirm ? "Delete" : "Save"}
        </Button>
      </div>
    </>
  );
}
function Position() {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-0 w-1 rounded-full bg-muted-foreground opacity-0"
    />
  );
}
function showPosition(event: UIEvent<HTMLElement>) {
  const area = event.currentTarget;
  const thumb = area.nextElementSibling;
  if (!(thumb instanceof HTMLElement) || area.scrollHeight <= area.clientHeight) return;
  thumb.style.top = (100 * area.scrollTop) / area.scrollHeight + "%";
  thumb.style.height = (100 * area.clientHeight) / area.scrollHeight + "%";
  for (const animation of thumb.getAnimations()) animation.cancel();
  thumb.animate([{ opacity: 0.6 }, { opacity: 0.6, offset: 0.7 }, { opacity: 0 }], 800);
}
