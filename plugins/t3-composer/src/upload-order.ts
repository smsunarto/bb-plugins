import type { ComposerAttachment, ExperimentalComposerPendingUpload } from "@get-bb/plugin-sdk/app";

export type PendingAttachmentUpload = ExperimentalComposerPendingUpload & {
  followingPaths?: readonly string[];
};

// BB 0.52 doesn't publish followingPaths. Track only overlapping picks for this draft.
export class UploadOrder {
  constructor(
    readonly draftKey: string | null,
    private readonly refresh: () => void,
  ) {}
  private readonly pending = new Map<File, string[]>();

  start(files: File[]) {
    const earlier = new Set(this.pending.values());
    const following: string[] = [];
    for (const file of files) this.pending.set(file, following);
    return (added: readonly ComposerAttachment[]) => {
      for (const file of files) this.pending.delete(file);
      for (const paths of earlier) paths.push(...added.map((item) => item.path));
      // The host can render the completed tile before its attach promise resolves.
      if (added.length && earlier.size && this.pending.size) this.refresh();
      return following;
    };
  }

  previews(uploads?: readonly PendingAttachmentUpload[]) {
    return uploads?.map((upload) =>
      upload.followingPaths ? upload : { ...upload, followingPaths: this.pending.get(upload.file) },
    );
  }
}

export function placeBeforeLaterPicks(
  current: readonly ComposerAttachment[],
  added: readonly ComposerAttachment[],
  following: readonly string[],
) {
  const moved = new Set(added.map((item) => item.path));
  const rest = current.filter((item) => !moved.has(item.path));
  const index = rest.findIndex((item) => following.includes(item.path));
  if (index < 0) return current;
  rest.splice(index, 0, ...current.filter((item) => moved.has(item.path)));
  return rest;
}
