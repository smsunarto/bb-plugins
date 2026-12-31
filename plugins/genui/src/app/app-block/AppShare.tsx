import { useMemo } from "react";
import { appTitle } from "../../core/app-block/appDocument";
import type { AnswerTarget } from "../block/LiveUi";
import { ShareActionButton, useCanShare, useThreadSharePayload } from "../block/share";

function AppShareButtonInner({
  html,
  threadId,
  full,
}: {
  html: string;
  threadId: string;
  full: boolean;
}) {
  const title = useMemo(() => appTitle(html) || "App", [html]);
  const payload = useThreadSharePayload(title, threadId);
  if (payload === null) return null;
  return (
    <span className="inline-flex" title={full ? "Share app" : undefined}>
      <ShareActionButton label="Share app" payload={payload} />
    </span>
  );
}

/**
 * Share control for an ```app block. Shares the thread's canonical URL only
 * (never clipped HTML), and reads its thread only when sharing is available
 * inside a thread.
 */
export function AppShareButton({
  html,
  target,
  full,
}: {
  html: string;
  target: AnswerTarget;
  full: boolean;
}) {
  const available = useCanShare();
  if (!available || target.kind !== "thread") return null;
  return <AppShareButtonInner html={html} threadId={target.threadId} full={full} />;
}
