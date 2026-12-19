import { useCallback, useLayoutEffect, useState } from "react";
import type { ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";

export function useUploadSend(
  attachments: NonNullable<ExperimentalComposerInput["attachments"]>,
  draft: () => string,
  submit: (blur: boolean) => void,
) {
  const { items = [], pendingUploads = [], error, isAttaching } = attachments;
  const [intent, setIntent] = useState<{
    draft: string;
    count: number;
    blur: boolean;
    drained?: string;
  } | null>(null);
  const cancel = useCallback(() => setIntent(null), []);
  const count = items.length + pendingUploads.length;
  const queue = useCallback(
    (blur: boolean) => setIntent({ draft: draft(), count, blur }),
    [draft, count],
  );

  useLayoutEffect(() => {
    if (!intent) return;
    const pending = pendingUploads.length || isAttaching;
    const valid = !error && draft() === intent.draft;
    if (valid && pending && !intent.drained) return;

    const paths = JSON.stringify(items.map((item) => item.path));
    if (valid && !pending && !intent.drained) {
      // BB drains pending IDs before publishing the upload error. Recheck the
      // next host update with the latest draft and submit gate.
      queueMicrotask(() =>
        setIntent((current) => (current === intent ? { ...intent, drained: paths } : current)),
      );
      return;
    }
    // oxlint-disable-next-line react/set-state-in-effect
    cancel();
    if (valid && !pending && intent.count === items.length && intent.drained === paths)
      submit(intent.blur);
  });
  return { queued: intent !== null, queue, cancel };
}
