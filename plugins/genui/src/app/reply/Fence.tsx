// One fenced block in an assistant reply: ```ui renders the spec language
// through LiveUi, ```app renders a sandboxed HTML app. BB's fence slot and the
// `::ui` line both mount this, so they behave the same.
import { memo, useCallback, useMemo, useState } from "react";
import {
  useBbNavigate,
  useComposers,
  useSdk,
  type ExperimentalLiveFileTarget,
} from "@get-bb/plugin-sdk/app";
import type { FenceLanguage } from "../../core/reply/reply";
import { createStreamingPreview } from "../../core/language/streaming";
import { fileOpenTarget, THREAD_STORAGE_PREFIX } from "../../core/reply/file-target";
import {
  workEnvironment,
  type WorkingThread,
} from "../../core/components/project/work-environment";
import { useAnswerComposers } from "./answerSheet";
import { LiveUi, RenderFailure, type AnswerTarget } from "../block/LiveUi";
import {
  useImageLoader,
  useLoadedData,
  useTextLoader,
  useVideoLoader,
} from "../block/useLoadedData";
import { useReplyIndex, useSuperseded } from "./useSuperseded";
import { loadingHeight } from "../block/reservedHeight";
import { FromChunk } from "../FromChunk";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useMotionScope } from "../components/kit/motion";
import { Loading } from "../components/kit/loading";

export interface ThreadActions {
  /** Posts `text` to the thread as the user's message: only for a thread without a composer on screen to stage answers in. */
  send(threadId: string, text: string): Promise<void>;
  openFile(threadId: string, path: string, line?: number): Promise<boolean>;
}

/**
 * Send and file-open for any thread on screen, and the thread composers
 * handed to their answer sheets (app/reply/answerSheet.ts). Stable across renders,
 * though the composer list changes on every keystroke.
 */
/**
 * The checkout a thread's files open in: its own environment, else for a bb
 * harness thread its first ready work environment, as the reads
 * (server/files/thread-files.ts) and shown paths (useWorkspaceRoot) take it. It stands in
 * for the checkout only: /tmp stays with the own environment's host or the
 * thread storage's.
 */
async function checkoutOf(
  sdk: ReturnType<typeof useSdk>,
  thread: WorkingThread,
  own: { readonly path?: unknown } | null,
): Promise<{ readonly id: string; readonly path: unknown } | null> {
  if (thread.environmentId !== null)
    return own === null ? null : { id: thread.environmentId, path: own.path };
  const working = await workEnvironment(sdk, thread);
  return working.status === "found"
    ? { id: working.environment.id, path: working.environment.path }
    : null;
}

export function useThreadActions(): ThreadActions {
  useAnswerComposers(useComposers());
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const send = useCallback(
    async (threadId: string, text: string) => {
      await sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
    },
    [sdk],
  );
  const openFile = useCallback(
    async (threadId: string, path: string, line?: number) => {
      const location = line === undefined ? null : ({ kind: "line", line, column: null } as const);
      const open = (target: ExperimentalLiveFileTarget) =>
        navigate.experimental_openFilePreview({ target, location });
      // An absolute path is placed by the thread's roots (core/reply/file-target.ts),
      // the same ones thread-files.ts reads Image(path) and Load(path) from; a
      // `$BB_THREAD_STORAGE/` path needs neither the thread nor its roots.
      const absolute = path.startsWith("/");
      const [thread, storage] = await Promise.all([
        path.startsWith(THREAD_STORAGE_PREFIX)
          ? null
          : sdk.threads.get({ threadId, include: "environment" }),
        absolute ? sdk.threads.storageLocation({ threadId }).catch(() => null) : null,
      ]);
      const environment =
        thread !== null && "environment" in thread ? (thread.environment ?? null) : null;
      const checkout = thread === null ? null : await checkoutOf(sdk, thread, environment);
      const workspace = typeof checkout?.path === "string" ? checkout.path : null;
      const target = fileOpenTarget(path, { storage: storage?.storageRootPath ?? null, workspace });
      if (target === null) return false;
      if (target.kind === "thread-storage")
        return open({ kind: "thread-storage", threadId, path: target.path });
      if (target.kind === "workspace") {
        return checkout === null
          ? false
          : open({ kind: "workspace", environmentId: checkout.id, path: target.path });
      }
      const hostId = typeof environment?.hostId === "string" ? environment.hostId : storage?.hostId;
      return hostId === undefined ? false : open({ kind: "host", hostId, path: target.path });
    },
    [sdk, navigate],
  );
  return useMemo(() => ({ send, openFile }), [send, openFile]);
}

export const Fence = memo(function Fence({
  language,
  code,
  complete,
  closed,
  stateKey,
  threadId,
  messageId,
  fence,
  actions,
}: {
  language: FenceLanguage;
  code: string;
  /** UI input stopped (closed or unclosed); apps arrive here only closed or streaming. The overlay uses text settlement. */
  complete: boolean;
  /** Local (bb-plugins): the block's closing fence arrived, so its source is all there is. */
  closed: boolean;
  stateKey: string;
  threadId: string;
  /** The assistant message holding the block: BB's message id, which is also its timeline row id. */
  messageId: string;
  /** Orders the message's blocks: the index among those of its language, or a `::ui` line's render order. */
  fence: number;
  actions: ThreadActions;
}) {
  return language === "app" ? (
    <AppFence
      code={code}
      complete={complete}
      stateKey={stateKey}
      threadId={threadId}
      messageId={messageId}
      fence={fence}
      actions={actions}
    />
  ) : (
    <UiFence
      code={code}
      complete={complete}
      closed={closed}
      stateKey={stateKey}
      threadId={threadId}
      messageId={messageId}
      fence={fence}
      actions={actions}
    />
  );
});

/** Where a block's answers go in its thread (see AnswerTarget), for ```ui blocks and apps alike. */
function useAnswerTarget(
  threadId: string,
  messageId: string,
  fence: number,
  actions: ThreadActions,
): AnswerTarget {
  const reply = useReplyIndex(threadId, messageId);
  return useMemo<AnswerTarget>(
    () => ({
      kind: "thread",
      threadId,
      messageId,
      fence,
      reply,
      send: (text) => actions.send(threadId, text),
    }),
    [threadId, messageId, fence, reply, actions],
  );
}

function AppFence({
  code,
  complete,
  stateKey,
  threadId,
  messageId,
  fence,
  actions,
}: {
  code: string;
  complete: boolean;
  stateKey: string;
  threadId: string;
  messageId: string;
  fence: number;
  actions: ThreadActions;
}) {
  const answers = useAnswerTarget(threadId, messageId, fence, actions);
  const superseded = useSuperseded(threadId, messageId);
  // Null while BB's outline is read: an app's answers stay open until it says.
  return (
    <FromChunk
      name="app"
      loading={
        <Skeleton className="my-3 w-full" style={{ height: loadingHeight(stateKey, "app") }} />
      }
    >
      {({ AppBlock }) => (
        <AppBlock
          html={code}
          ready={complete}
          stateKey={stateKey}
          answers={answers}
          superseded={superseded === true}
        />
      )}
    </FromChunk>
  );
}

function UiFence({
  code,
  complete,
  closed,
  stateKey,
  threadId,
  messageId,
  fence,
  actions,
}: {
  code: string;
  complete: boolean;
  closed: boolean;
  stateKey: string;
  threadId: string;
  messageId: string;
  fence: number;
  actions: ThreadActions;
}) {
  const [preview] = useState(createStreamingPreview);
  const { result, shown } = useMemo(() => preview(code), [preview, code]);
  const data = useLoadedData({ threadId }, shown?.program ?? null);
  const loadImage = useImageLoader({ threadId }, stateKey);
  const readText = useTextLoader({ threadId });
  const loadVideo = useVideoLoader({ threadId });
  const answers = useAnswerTarget(threadId, messageId, fence, actions);
  const openFile = useCallback(
    (path: string, line?: number) => actions.openFile(threadId, path, line),
    [actions, threadId],
  );
  const superseded = useSuperseded(threadId, messageId);
  const motion = useMotionScope();

  // Local (bb-plugins): a closed block that doesn't compile shows why, never
  // the part of it that does: the rest may change what that part means.
  if (shown?.program == null || (closed && !result.complete)) {
    return complete ? (
      <RenderFailure source={code} diagnostics={result.diagnostics} />
    ) : (
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- the shared Skeleton renders a div
      <Loading {...motion} label="Building UI" className="not-prose my-3 h-20 rounded-xl" />
    );
  }
  return (
    <LiveUi
      program={shown.program}
      compileDiagnostics={complete && !result.complete ? result.diagnostics : shown.diagnostics}
      source={code}
      stateKey={stateKey}
      data={data}
      answers={answers}
      openFile={openFile}
      loadImage={loadImage}
      readText={readText}
      loadVideo={loadVideo}
      superseded={superseded}
      threadId={threadId}
      blockKey={stateKey}
      streaming={!complete}
      open={complete ? undefined : shown.open}
    />
  );
}
