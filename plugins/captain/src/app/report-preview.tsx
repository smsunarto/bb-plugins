import { useState } from "react";
import { TapButton } from "./banner-dismiss.tsx";
import { useCaptainMutation } from "./rpc-hooks.ts";
import type { NoteItem } from "../contract/queue.ts";
import { PREVIEW_LIMIT } from "../contract/preview.ts";

async function localImage(id: string, mime: string, size: number) {
  const response = await fetch(
    "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=" + encodeURIComponent(id),
    { signal: AbortSignal.timeout(15000), redirect: "error" },
  );
  if (
    !response.ok ||
    !response.body ||
    response.headers.get("Content-Type") !== mime ||
    Number(response.headers.get("Content-Length")) !== size
  )
    throw new Error();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== size) throw new Error();
  return new Promise<string>((resolve, reject) => {
    const file = new FileReader();
    file.addEventListener("load", () => resolve(String(file.result)));
    file.addEventListener("error", reject);
    file.readAsDataURL(new Blob([bytes], { type: mime }));
  });
}
export function ReportPreview({
  captainId,
  evidence,
}: {
  captainId: string;
  evidence: NoteItem["evidence"];
}) {
  type FileRef = { token: string; id: string };
  const [image, setImage] = useState<{ src: string; ref: FileRef } | null>(null);
  const outcome = useCaptainMutation("reportPreviewResult");
  function record(ref: FileRef, loaded: boolean) {
    void outcome.mutate({ captainId, ...ref, loaded }).catch(() => failed(true));
  }
  const [index, select] = useState(0);
  const [loading, busy] = useState(false);
  const [error, failed] = useState(false);
  const request = useCaptainMutation("reportPreview");
  if (!evidence?.length) return null;
  async function load(i: number) {
    const ref = evidence?.[i];
    if (!ref) return;
    busy(true);
    select(i);
    failed(false);
    setImage(null);
    try {
      const { size, mime, base64 } = await request.mutate({ captainId, ...ref });
      if (size <= 0 || size > PREVIEW_LIMIT || !/^image\/(png|jpeg|webp|gif)$/u.test(mime))
        throw new Error();
      if (base64 === null) {
        try {
          setImage({ ref, src: await localImage(ref.id, mime, size) });
        } catch {
          record(ref, false);
          failed(true);
        }
      } else setImage({ ref, src: "data:" + mime + ";base64," + base64 });
    } catch {
      failed(true);
    } finally {
      busy(false);
    }
  }
  return (
    <div className="col-span-full flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1">
        <TapButton
          disabled={loading}
          className="min-w-0 max-md:min-h-11"
          onClick={() => (image ? setImage(null) : void load(index))}
        >
          <span className="truncate">
            {loading
              ? "Loading…"
              : image
                ? "Hide preview"
                : error
                  ? "Retry preview"
                  : "Preview evidence"}
          </span>
        </TapButton>
        {evidence.length > 1 && (
          <TapButton
            className="max-md:min-h-11"
            disabled={loading}
            onClick={() => void load((index + 1) % evidence.length)}
          >
            Next ({index + 1}/{evidence.length})
          </TapButton>
        )}
      </div>
      {error && (
        <p role="alert" className="m-0 text-xs text-warning-text">
          Preview unavailable. Check that the file still exists and is a PNG, JPEG, GIF or WebP up
          to 2 MiB.
        </p>
      )}
      {image && (
        <img
          className="max-h-48 max-w-full object-contain"
          key={image.ref.token + ":" + image.ref.id}
          src={image.src}
          onLoad={() => record(image.ref, true)}
          alt="Report evidence"
          onError={() => {
            record(image.ref, false);
            setImage(null);
            failed(true);
          }}
        />
      )}
    </div>
  );
}
