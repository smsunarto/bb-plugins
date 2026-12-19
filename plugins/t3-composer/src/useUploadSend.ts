import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ComposerAttachment, ExperimentalComposerInput } from "@get-bb/plugin-sdk/app";

type Batch = Promise<readonly ComposerAttachment[] | null>;

export function useUploadSend(
  attachments: NonNullable<ExperimentalComposerInput["attachments"]>,
  draft: () => string,
  submit: (blur: boolean) => void,
) {
  const { items = [], pendingUploads = [], error, isAttaching } = attachments;
  const active = useRef(new Set<Batch>());
  const [intent, setIntent] = useState<{
    draft: string;
    paths: Set<string>;
    blur: boolean;
    complete: boolean;
  } | null>(null);
  const cancel = useCallback(() => setIntent(null), []);

  // The host drains individual pending IDs before reporting a batch failure.
  // Only the full attach result accounts for files that already disappeared.
  const track = useCallback((operation: Promise<readonly ComposerAttachment[]>, count: number) => {
    setIntent(null);
    const batch = operation.then(
      (added) => (added.length === count ? added : null),
      () => null,
    );
    active.current.add(batch);
    void batch.then(() => active.current.delete(batch));
  }, []);

  const queue = useCallback(
    (blur: boolean) => {
      const request = {
        draft: draft(),
        paths: new Set(items.map((item) => item.path)),
        blur,
        complete: false,
      };
      setIntent(request);
      void Promise.all(active.current).then((results) => {
        setIntent((current) => {
          if (current !== request) return current;
          if (!results.length) return null;
          const paths = new Set(request.paths);
          for (const batch of results) {
            if (!batch) return null;
            for (const item of batch) paths.add(item.path);
          }
          return { ...request, paths, complete: true };
        });
        return undefined;
      });
    },
    [draft, items],
  );

  useLayoutEffect(() => {
    if (!intent) return;
    const invalid = error || draft() !== intent.draft;
    if (!invalid && (!intent.complete || pendingUploads.length || isAttaching)) return;
    // oxlint-disable-next-line react/set-state-in-effect
    cancel();
    if (
      !invalid &&
      items.length === intent.paths.size &&
      items.every((item) => intent.paths.has(item.path))
    )
      submit(intent.blur);
  });
  return { queued: intent !== null, queue, cancel, track };
}
