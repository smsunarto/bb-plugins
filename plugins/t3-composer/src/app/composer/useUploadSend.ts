import { useCallback, useLayoutEffect, useState } from "react";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";

export function useUploadSend(
  attachments: NonNullable<ExperimentalComposerInput["attachments"]>,
  draft: () => string,
  submit: (blur: boolean, stay: boolean) => void,
) {
  const { items = [], pendingUploads = [], error, isAttaching } = attachments;
  const [intent, setIntent] = useState<{
    draft: string;
    count: number;
    originalPaths: string[];
    uploads: Map<string, File>;
    blur: boolean;
    stay: boolean;
    drained?: string;
  } | null>(null);
  const cancel = useCallback(() => setIntent(null), []);
  const count = items.length + pendingUploads.length;
  const queue = useCallback(
    (blur: boolean, stay = false) =>
      setIntent({
        draft: draft(),
        count,
        blur,
        stay,
        originalPaths: items.map((item) => item.path),
        uploads: new Map(pendingUploads.map(({ id, file }) => [id, file])),
      }),
    [draft, count, items, pendingUploads],
  );

  useLayoutEffect(() => {
    if (!intent) return;
    const pending = pendingUploads.length || isAttaching;
    const paths = new Set(items.map((item) => item.path));
    const valid =
      !error &&
      draft() === intent.draft &&
      intent.originalPaths.every((path) => paths.has(path)) &&
      pendingUploads.every(({ id, file }) => intent.uploads.get(id) === file);
    if (valid && pending && !intent.drained) return;

    const snapshot = JSON.stringify([...paths]);
    if (valid && !pending && !intent.drained) {
      // BB drains pending IDs before publishing the upload error. Recheck the
      // next host update with the latest draft and submit gate.
      queueMicrotask(() =>
        setIntent((current) => (current === intent ? { ...intent, drained: snapshot } : current)),
      );
      return;
    }
    // oxlint-disable-next-line react/set-state-in-effect
    cancel();
    if (valid && !pending && intent.count === items.length && intent.drained === snapshot)
      submit(intent.blur, intent.stay);
  });
  return { queued: intent !== null, queue, cancel };
}
