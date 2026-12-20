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
import { isDraftEmpty } from "../composer-draft";
import { currentPlatform } from "../model-picker/model-shortcuts";
import { templateContract } from "./contract";
import { restorePromptStash, stashComposerDraft } from "./events";
import { hasExpiredAttachments, type PromptStashEntry } from "./store";
import { useTemplateChange } from "./useTemplateChange";

const touch = "max-md:min-h-11 pointer-coarse:min-h-11 whitespace-nowrap";
const scroll = "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";
export default function PromptStashDialog({
  open,
  composer,
  onOpenChange,
  retryMigration,
}: {
  open: boolean;
  composer: PluginComposerApi | null;
  onOpenChange: (open: boolean) => void;
  retryMigration?: (() => void) | undefined;
}) {
  const active = useActiveComposer();
  const target = composer ?? active;
  const query = useRpcQuery({ contract: templateContract, method: "templates", input: null });
  const { mutate, isPending } = useTemplateChange();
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
              <Button variant="secondary" className={touch} onClick={retryMigration}>
                Retry importing saved drafts
              </Button>
            )}
            {query.error && (
              <Button variant="secondary" className={touch} onClick={() => void query.refetch()}>
                Refresh failed · Retry
              </Button>
            )}
            <div className="relative min-h-0 flex-1">
              <div onScroll={showPosition} className={scroll + " h-full"}>
                {!matches && !query.error && (
                  <div className="h-10 animate-pulse rounded-md bg-muted" />
                )}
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
                disabled={!target || isDraftEmpty(target.draft) || isPending}
                onClick={async () => {
                  if (
                    target &&
                    (await stashComposerDraft({ composer: target, mutate, showError: setNotice }))
                  )
                    onOpenChange(false);
                }}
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
