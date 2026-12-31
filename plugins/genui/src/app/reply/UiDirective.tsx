// The `::ui{id="…"}` line in a reply shows the UI or app render_ui stored
// under that id, through the same Fence as a ```ui or ```app block. It also
// shows the UIs of the show_ui pilot, which had no thread of their own.
import type { ReactNode } from "react";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import { CompactButton } from "@bb-plugins/ui/button";
import { UI_ID } from "../../core/reply/reply";
import { useMotionScope } from "../components/kit/motion";
import { DirectiveSkeleton } from "./DirectiveSkeleton";
import { Fence, useThreadActions } from "./Fence";
import { directiveStateKey, pilotStateKey } from "../block/reservedHeight";
import { useSourceChunks } from "../chunks";
import { useFixedRead } from "../reads";

export function UiDirective({ attributes, message }: PluginMessageDirectiveProps) {
  const id = attributes.id;
  // The directive's syntax is the agent's, never the person's: a broken one reads as one quiet line.
  if (id === undefined || !UI_ID.test(id)) return <Notice>This UI isn&apos;t available.</Notice>;
  return <StoredUi key={`${message.threadId}:${id}`} attributes={attributes} message={message} />;
}

function StoredUi({
  attributes,
  message,
}: Pick<PluginMessageDirectiveProps, "attributes" | "message">) {
  const id = attributes.id!;
  const { threadId, id: messageId } = message;
  // One never changes, and one that isn't there won't appear.
  const { data, error, isFetching, refetch } = useFixedRead("get_ui", { threadId, id });
  const actions = useThreadActions();
  const motion = useMotionScope();
  const whole = useSourceChunks(data?.source ?? null, data?.language ?? "ui");

  if (data === null) return <Notice>This UI is no longer available.</Notice>;
  if (data === undefined || !whole) {
    if (data !== undefined || error === null || isFetching)
      return <DirectiveSkeleton {...motion} attributes={attributes} message={message} />;
    return (
      <Notice>
        This UI couldn&apos;t be loaded.{" "}
        <CompactButton
          variant="plain"
          size="xs"
          onClick={() => void refetch()}
          className="-my-1 h-auto px-1 py-0 text-xs text-foreground underline underline-offset-3 [@media(pointer:coarse)]:min-h-11"
        >
          Try again
        </CompactButton>
      </Notice>
    );
  }
  const { source, language, order } = data;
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

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="not-prose my-3 flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      {children}
    </p>
  );
}
