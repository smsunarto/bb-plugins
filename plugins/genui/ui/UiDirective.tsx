// The `::ui{id="…"}` message directive renders UIs stored by the retired
// show_ui tool, so replies written during the pilot keep rendering. New
// replies write ```ui blocks instead (SlotFence).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useComposer, useRpc, useSdk, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { compile } from "../core";
import type { rpcContract } from "../server";
import { useAnswerComposers } from "./answerSheet";
import { LiveUi, RenderFailure, type AnswerTarget } from "./LiveUi";
import { useImageLoader, useLoadedData, useTextLoader, useVideoLoader } from "./useLoadedData";
import { storedHeight } from "./reservedHeight";
import { useReplyIndex, useSuperseded } from "./useSuperseded";
import { useMotionScope } from "./components/motion";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** Held for a UI that has never been measured. */
const UNMEASURED_HEIGHT = 112;

const UI_ID = /^[a-z0-9]{10}$/;

export function UiDirective({ attributes, message, openWorkspaceFile }: PluginMessageDirectiveProps) {
  const id = attributes.id;
  // The directive's syntax is the agent's, never the person's: a retired or broken one reads as one quiet line.
  const [attempt, setAttempt] = useState(0);
  if (id === undefined || !UI_ID.test(id)) return <Notice>This UI isn&apos;t available.</Notice>;
  return (
    <StoredUi
      // A retry mounts a fresh load.
      key={`${id}:${attempt}`}
      id={id}
      retry={() => setAttempt((count) => count + 1)}
      threadId={message.threadId}
      messageId={message.id}
      openWorkspaceFile={openWorkspaceFile}
    />
  );
}

type Load =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; source: string };

/** Sources already read, by id: a stored UI never changes, so scrolling back to it loads nothing. */
const SOURCES = new Map<string, string>();

function StoredUi({
  id,
  threadId,
  messageId,
  openWorkspaceFile,
  retry,
}: {
  id: string;
  threadId: string;
  /** The assistant message holding the directive. */
  messageId: string;
  openWorkspaceFile: PluginMessageDirectiveProps["openWorkspaceFile"];
  /** Loads it again, after a failure that may pass. */
  retry: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const composer = useComposer();
  useAnswerComposers(useMemo(() => [composer], [composer]));
  const stateKey = `bb.genui.state:${id}`;
  const [load, setLoad] = useState<Load>(() => {
    const source = SOURCES.get(id);
    return source === undefined ? { status: "loading" } : { status: "ready", source };
  });
  useEffect(() => {
    // Another copy of it may have read it since this one rendered.
    const known = SOURCES.get(id);
    if (known !== undefined) {
      setLoad((previous) => (previous.status === "ready" ? previous : { status: "ready", source: known }));
      return;
    }
    let live = true;
    rpc.call("get_ui", { id }).then(
      ({ source }) => {
        SOURCES.set(id, source);
        if (live) setLoad({ status: "ready", source });
      },
      (cause: unknown) => {
        if (live) setLoad({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, id]);
  const source = load.status === "ready" ? load.source : "";
  const compiled = useMemo(() => compile(source), [source]);
  const reply = useReplyIndex(threadId, messageId);
  const answers = useMemo<AnswerTarget>(
    () => ({
      kind: "thread",
      threadId,
      messageId,
      fence: 0,
      reply,
      send: async (text) => {
        await sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] });
      },
    }),
    [sdk, threadId, messageId, reply],
  );
  const data = useLoadedData({ threadId }, compiled.program);
  const loadImage = useImageLoader({ threadId }, stateKey);
  const readText = useTextLoader({ threadId });
  const loadVideo = useVideoLoader({ threadId });
  const superseded = useSuperseded(threadId, messageId);
  const motion = useMotionScope();

  switch (load.status) {
    case "loading":
      return (
        <Skeleton
          {...motion}
          role="status"
          aria-label="Loading UI"
          className="not-prose my-3 rounded-lg border border-border"
          style={{ height: storedHeight(stateKey) ?? UNMEASURED_HEIGHT }}
        />
      );
    case "failed":
      // Stored UIs belong to the retired show_ui tool: one that is gone stays gone; anything else may pass.
      return load.message.endsWith("not found") ? (
        <Notice>This UI is no longer available.</Notice>
      ) : (
        <Notice>
          This UI couldn&apos;t be loaded.{" "}
          <CompactButton
            variant="plain"
            size="xs"
            onClick={retry}
            className="-my-1 h-auto px-1 py-0 text-xs text-foreground underline underline-offset-3 [@media(pointer:coarse)]:min-h-11"
          >
            Try again
          </CompactButton>
        </Notice>
      );
    case "ready":
      return compiled.program === null ? (
        <RenderFailure source={source} diagnostics={compiled.diagnostics} />
      ) : (
        <LiveUi
          program={compiled.program}
          compileDiagnostics={compiled.diagnostics}
          source={source}
          stateKey={stateKey}
          data={data}
          answers={answers}
          openFile={openWorkspaceFile}
          loadImage={loadImage}
          readText={readText}
          loadVideo={loadVideo}
          superseded={superseded}
          threadId={threadId}
          blockKey={stateKey}
        />
      );
  }
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="not-prose my-3 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      {children}
    </p>
  );
}
