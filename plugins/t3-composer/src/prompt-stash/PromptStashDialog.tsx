import { useCallback, useState } from "react";
import {
  experimental_useActiveComposer as useActiveComposer,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { Alert, AlertDescription, AlertTitle } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { Icon } from "@bb-plugins/ui/icon";
import { isDraftEmpty } from "../composer-draft";
import { currentPlatform } from "../model-picker/model-shortcuts";
import { restorePromptStash, stashComposerDraft } from "./events";
import {
  deletePromptStash,
  formatStashTimestamp,
  hasExpiredAttachments,
  stashContextTag,
  stashPreviewText,
  usePromptStashes,
  type PromptStashEntry,
} from "./store";

export interface PromptStashDialogProps {
  open: boolean;
  composer: PluginComposerApi | null;
  onOpenChange: (open: boolean) => void;
}

export default function PromptStashDialog({
  open,
  composer: explicitComposer,
  onOpenChange,
}: PromptStashDialogProps) {
  const activeComposer = useActiveComposer();
  const targetComposer = explicitComposer ?? activeComposer;
  const stashes = usePromptStashes();
  const [notice, setNotice] = useState<string | null>(null);
  const shortcutLabel = currentPlatform() === "mac" ? "⌘S" : "Ctrl+S";
  const canStashCurrent = Boolean(targetComposer && !isDraftEmpty(targetComposer.draft));

  const handleStashCurrent = useCallback(() => {
    if (!targetComposer) return;
    setNotice(null);
    const result = stashComposerDraft({
      composer: targetComposer,
      showError: setNotice,
    });
    if (result.kind === "stashed") {
      setNotice(null);
    }
  }, [targetComposer]);

  const handleRestore = useCallback(
    (entry: PromptStashEntry) => {
      if (!targetComposer) {
        setNotice("Open a thread or New thread composer to restore this stash.");
        return;
      }
      setNotice(null);
      const result = restorePromptStash({
        composer: targetComposer,
        entry,
        showError: setNotice,
      });
      if (result.kind === "restored") {
        onOpenChange(false);
      }
    },
    [onOpenChange, targetComposer],
  );

  const handleDelete = useCallback((id: string) => {
    deletePromptStash(id);
  }, []);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-t3-prompt-stash-dialog=""
        className="max-h-[82dvh] max-w-lg gap-3 overflow-hidden p-4"
      >
        <DialogHeader className="gap-1 pr-7">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="truncate text-sm font-medium">Prompt stash</DialogTitle>
              {stashes.length > 0 ? (
                <Badge variant="count" size="sm" className="shrink-0">
                  {stashes.length}
                </Badge>
              ) : null}
            </div>
            {canStashCurrent ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-t3-stash-current=""
                onClick={handleStashCurrent}
                className="h-7 shrink-0 gap-1.5 px-2.5 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
              >
                <Icon name="Archive" className="size-3.5" aria-hidden />
                <span className="truncate">Stash draft</span>
              </Button>
            ) : null}
          </div>
          <DialogDescription className="text-xs">
            Press {shortcutLabel} inside the composer to stash a draft or restore the latest one.
          </DialogDescription>
        </DialogHeader>

        {notice ? (
          <Alert variant="warning" data-t3-stash-notice="" className="px-3 py-2 text-xs">
            <Icon name="AlertTriangle" className="size-4" aria-hidden />
            <AlertTitle className="text-xs">Notice</AlertTitle>
            <AlertDescription className="text-xs">{notice}</AlertDescription>
          </Alert>
        ) : null}

        {stashes.length === 0 ? (
          <div
            data-t3-stash-empty=""
            className="flex flex-col items-center gap-1.5 rounded-lg border border-border bg-muted p-5 text-center"
          >
            <Icon name="Archive" className="size-5 text-muted-foreground" aria-hidden />
            <p className="text-sm font-medium text-foreground">No stashed prompts yet</p>
            <p className="text-xs text-muted-foreground">
              Type a prompt and press {shortcutLabel} to save it here for later.
            </p>
          </div>
        ) : (
          <ul
            data-t3-stash-list=""
            className="flex min-h-0 max-h-[56dvh] flex-col gap-2 overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {stashes.map((entry) => {
              const preview = stashPreviewText(entry);
              const tag = stashContextTag(entry.context);
              const expired = hasExpiredAttachments(entry);
              const relativeTime = formatStashTimestamp(entry.createdAt);
              const absoluteTime = new Date(entry.createdAt).toLocaleString();
              const attachmentCount = entry.attachments.length;
              return (
                <li
                  key={entry.id}
                  data-t3-stash-item={entry.id}
                  className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
                >
                  <p className="line-clamp-2 break-words text-sm text-foreground">{preview}</p>
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="shrink-0 whitespace-nowrap" title={absoluteTime}>
                      {relativeTime}
                    </span>
                    {tag ? (
                      <Badge variant="secondary" size="sm" className="max-w-44 truncate">
                        {tag}
                      </Badge>
                    ) : null}
                    {attachmentCount > 0 ? (
                      <Badge variant="outline" size="sm" className="shrink-0 gap-1">
                        <Icon name="Paperclip" className="size-3" aria-hidden />
                        <span>
                          {attachmentCount === 1
                            ? "1 attachment"
                            : `${attachmentCount} attachments`}
                        </span>
                      </Badge>
                    ) : null}
                    {expired ? (
                      <Badge
                        variant="warning"
                        size="sm"
                        data-t3-stash-expiry-warning=""
                        className="shrink-0 gap-1"
                        title="Uploaded files expire after 24 hours and may need to be re-attached."
                      >
                        <Icon name="AlertTriangle" className="size-3" aria-hidden />
                        <span>Uploads &gt;24h may expire</span>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center justify-end gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label="Delete stash"
                      data-t3-stash-delete={entry.id}
                      onClick={() => handleDelete(entry.id)}
                      className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    >
                      <Icon name="Trash2" className="size-3.5" aria-hidden />
                      <span className="truncate">Delete</span>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      aria-label="Restore stash"
                      data-t3-stash-restore={entry.id}
                      disabled={!targetComposer}
                      onClick={() => handleRestore(entry)}
                      className="h-7 gap-1 px-2.5 text-xs max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                    >
                      <Icon name="RotateCcw" className="size-3.5" aria-hidden />
                      <span className="truncate">Restore</span>
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
