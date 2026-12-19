import { useCallback, useLayoutEffect, useState } from "react";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";

interface UploadSend {
  draft: () => string;
  attachments: NonNullable<ExperimentalComposerInput["attachments"]>;
  ready: boolean;
  submit: () => void;
}

export function useUploadSend({ draft, attachments, ready, submit }: UploadSend) {
  const { items = [], pendingUploads = [], error, isAttaching } = attachments;
  const [intent, setIntent] = useState<{
    draft: string;
    paths: Set<string>;
    uploads: Set<string>;
    names: string[];
  } | null>(null);

  const queue = useCallback(() => {
    setIntent({
      draft: draft(),
      paths: new Set(items.map((item) => item.path)),
      uploads: new Set(pendingUploads.map((upload) => upload.id)),
      names: pendingUploads.map((upload) => upload.file.name).sort(),
    });
  }, [draft, items, pendingUploads]);

  const cancel = useCallback(() => setIntent(null), []);

  useLayoutEffect(() => {
    if (!intent) return;
    const invalid =
      error ||
      draft() !== intent.draft ||
      pendingUploads.some((upload) => !intent.uploads.has(upload.id)) ||
      !Array.from(intent.paths).every((path) => items.some((item) => item.path === path));
    if (!invalid && (pendingUploads.length || isAttaching)) return;

    // Both success and failure drain pendingUploads. Consume this intent before
    // calling the current host action, even when its error hasn't arrived yet.
    // oxlint-disable-next-line react/set-state-in-effect
    cancel();
    if (invalid || !ready) return;
    const added = items
      .filter((item) => !intent.paths.has(item.path))
      .map((item) => item.name)
      .sort();
    if (added.length === intent.names.length && added.every((name, i) => name === intent.names[i]))
      submit();
  });

  return { queued: intent !== null, queue, cancel };
}
