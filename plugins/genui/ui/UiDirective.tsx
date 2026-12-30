// The `::ui{id="…"}` line in a reply shows the UI or app render_ui stored
// under that id, through the same Fence as a ```ui or ```app block. It also
// shows the UIs of the show_ui pilot, which had no thread of their own.
import { useEffect, useState, type ReactNode } from "react";
import { useRpc, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { UI_ID } from "../core/reply";
import type { ReadUi } from "../project/stored-ui";
import type { rpcContract } from "../server";
import { useMotionScope } from "./components/motion";
import { Fence, useThreadActions } from "./Fence";
import { directiveLoadingHeight, directiveStateKey, pilotStateKey } from "./reservedHeight";

export function UiDirective({ attributes, message }: PluginMessageDirectiveProps) {
  const id = attributes.id;
  // The directive's syntax is the agent's, never the person's: a broken one reads as one quiet line.
  if (id === undefined || !UI_ID.test(id)) return <Notice>This UI isn&apos;t available.</Notice>;
  const { threadId, id: messageId } = message;
  return (
    <StoredUi key={`${threadId}:${id}`} id={id} threadId={threadId} messageId={messageId} />
  );
}

type Load =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  /** This thread has no such UI: another read answers the same. */
  | { readonly status: "missing" }
  | { readonly status: "ready"; readonly ui: ReadUi };

/** UIs already read, by thread and id: a stored UI never changes, so scrolling back to it loads nothing. */
const READ = new Map<string, ReadUi>();

function useStoredUi(threadId: string, id: string): { load: Load; retry: () => void } {
  const rpc = useRpc<typeof rpcContract>();
  const key = `${threadId}:${id}`;
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>(() => {
    const ui = READ.get(key);
    return ui === undefined ? { status: "loading" } : { status: "ready", ui };
  });
  useEffect(() => {
    // Another copy of it may have read it since this one rendered.
    const known = READ.get(key);
    if (known !== undefined) {
      setLoad((previous) =>
        previous.status === "ready" ? previous : { status: "ready", ui: known },
      );
      return;
    }
    let live = true;
    rpc.call("get_ui", { threadId, id }).then(
      (ui) => {
        if (ui !== null) READ.set(key, ui);
        if (live) setLoad(ui === null ? { status: "missing" } : { status: "ready", ui });
      },
      () => {
        if (live) setLoad({ status: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, key, threadId, id, attempt]);
  const retry = () => {
    setLoad({ status: "loading" });
    setAttempt((count) => count + 1);
  };
  return { load, retry };
}

function StoredUi({
  id,
  threadId,
  messageId,
}: {
  id: string;
  threadId: string;
  /** The assistant message holding the directive. */
  messageId: string;
}) {
  const { load, retry } = useStoredUi(threadId, id);
  const actions = useThreadActions();
  const motion = useMotionScope();

  switch (load.status) {
    case "loading":
      return (
        <Skeleton
          {...motion}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- the shared Skeleton renders a div
          role="status"
          aria-label="Loading UI"
          className="not-prose my-3 rounded-lg border border-border"
          style={{ height: directiveLoadingHeight(messageId, id) }}
        />
      );
    case "missing":
      return <Notice>This UI is no longer available.</Notice>;
    case "failed":
      return (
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
    case "ready": {
      const { source, language, order } = load.ui;
      return (
        <div data-genui-fence="" data-genui-renderer="directive">
          <Fence
            language={language}
            code={source}
            complete
            closed
            stateKey={order === 0 ? pilotStateKey(id) : directiveStateKey(messageId, id)}
            threadId={threadId}
            messageId={messageId}
            fence={order}
            actions={actions}
          />
        </div>
      );
    }
  }
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="not-prose my-3 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      {children}
    </p>
  );
}
