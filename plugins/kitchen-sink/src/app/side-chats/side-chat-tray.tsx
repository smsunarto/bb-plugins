import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@bb-plugins/ui/utils";
import { useEnvironmentTag } from "./environment-tag.tsx";

const FOOTER = "[data-new-thread-footer]";

/** bb's row above the composer inside `frame`, followed when bb draws the composer anew. */
function useFooter(frame: HTMLElement | null): Element | null {
  const [footer, setFooter] = useState<Element | null>(null);
  useEffect(() => {
    if (!frame) return;
    let current: Element | null = null;
    const find = () => {
      if (current?.isConnected) return;
      current = frame.querySelector(FOOTER);
      setFooter(current);
    };
    find();
    const observer = new MutationObserver(find);
    observer.observe(frame, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [frame]);
  return footer;
}

function TrayLabel({
  icon,
  title,
  className,
  children,
}: {
  icon: ReactNode;
  title: string;
  className?: string;
  children: string;
}) {
  return (
    <div
      title={title}
      className={cn(
        "flex h-7 min-w-0 items-center gap-1.5 px-2 leading-tight text-muted-foreground",
        className,
      )}
    >
      {icon}
      <span className="min-w-0 truncate">{children}</span>
    </div>
  );
}

/**
 * Where a new side chat will run, spaced and worded as in the thread composer that takes its place.
 *
 * DOM hack: bb's new-thread composer offers pickers here and has no prop to lock them, and a side
 * chat always runs where its parent does. `composer-styles.ts` removes bb's pickers, and this puts
 * plain labels in the same row, the only place this plugin renders into bb's DOM. It is a flex
 * item of that row, so it gives way to the session options bb keeps at the other end.
 */
export function SideChatTray({
  frame,
  projectName,
  environmentId,
}: {
  frame: HTMLElement | null;
  projectName: string | null;
  environmentId: string | null;
}) {
  const footer = useFooter(frame);
  const environment = useEnvironmentTag(environmentId);
  if (!footer) return null;
  return createPortal(
    <div data-ks-side-chat-tray="" className="order-first flex min-w-0 flex-1 basis-0 gap-2">
      {projectName ? (
        <TrayLabel
          icon={<Icon name="Folder" className="size-4 shrink-0" aria-hidden />}
          title={`Project: ${projectName}`}
          // On a phone the thread composer names only the environment.
          className={cn("max-w-40", environmentId && "max-md:hidden")}
        >
          {projectName}
        </TrayLabel>
      ) : null}
      {environment ? (
        <TrayLabel
          icon={environment.icon}
          title={`Environment: ${environment.label}`}
          className={cn("gap-1 max-md:font-medium", !environment.isMachine && "md:gap-3.5 md:pl-1")}
        >
          {environment.label}
        </TrayLabel>
      ) : null}
    </div>,
    footer,
  );
}
