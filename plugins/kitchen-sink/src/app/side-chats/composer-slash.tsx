import {
  experimental_useAppPanel as useAppPanel,
  useBbContext,
  useComposer,
  type ExperimentalPanelController,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { parseSideChatSlashCommand } from "../../shared/side-chats-core.ts";
import { openSideChatsTab, registerSideChatOpener } from "./target.ts";
import "./side-chats.css";

const KEEP_COMPOSER_FOCUS = {
  onPointerDown: (event: { preventDefault(): void }) => event.preventDefault(),
  onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(),
};

/**
 * Open the Side chats panel from a composer draft. Strips a leading `/side` or `/btw`
 * prefix when present; clears the parent draft only after `openTab` accepts the request.
 */
export function launchSideChatFromComposer(
  composer: PluginComposerApi,
  panel: ExperimentalPanelController,
  fallbackMode: "compose" | "create" = "create",
): boolean {
  const parsed = parseSideChatSlashCommand(composer.text);
  const question = parsed ? parsed.question : composer.text.trim();
  const opened =
    question.length > 0 && fallbackMode === "create"
      ? openSideChatsTab(panel, { kind: "create", question })
      : openSideChatsTab(panel, { kind: "compose", ...(question ? { question } : {}) });
  if (!opened) return false;
  if (parsed || question.length > 0) {
    composer.replace({ text: "", mentions: [] });
  }
  return true;
}

function hasOpenListbox(doc: Document): boolean {
  const listbox = doc.querySelector('[role="listbox"]');
  if (!listbox) return false;
  const rect = listbox.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isEditableElement(node: EventTarget | null): boolean {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable) return true;
  return node.tagName === "TEXTAREA" || node.tagName === "INPUT";
}

/**
 * Composer banner active only when the parent thread composer starts with `/side` or `/btw`.
 * Also lends the thread's side-panel opener to the selection content script.
 */
export function SideChatSlashBanner() {
  const composer = useComposer();
  const panel = useAppPanel();
  const route = useBbContext();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const inView = threadId !== null && route.threadId === threadId;

  useLayoutEffect(() => {
    if (!threadId) return;
    return registerSideChatOpener(threadId, panel, inView);
  }, [threadId, panel, inView]);

  const parsed = useMemo(() => parseSideChatSlashCommand(composer.text), [composer.text]);

  const runSlashCommand = useCallback(() => {
    launchSideChatFromComposer(composer, panel);
  }, [composer, panel]);

  useEffect(() => {
    if (!parsed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.isComposing
      ) {
        return;
      }
      if (!isEditableElement(event.target)) return;
      if (hasOpenListbox(document)) return;
      // Do not hijack Enter inside another dialog or inside the Side chats panel itself.
      if (
        event.target instanceof HTMLElement &&
        (event.target.closest('[role="dialog"]') ||
          event.target.closest('[data-testid="side-chats-tab"]'))
      ) {
        return;
      }
      const opened = launchSideChatFromComposer(composer, panel);
      if (opened) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [composer, panel, parsed]);

  if (!parsed) return null;

  return (
    <div
      data-bb-plugin="kitchen-sink"
      data-testid="side-chat-slash-banner"
      className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Badge variant="info" size="sm" className="shrink-0">
          /{parsed.command}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {parsed.question.length > 0
            ? "Press Enter to ask in an ephemeral side chat"
            : "Type a question, or press Enter to open Side chats"}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          {...KEEP_COMPOSER_FOCUS}
          className="shrink-0 whitespace-nowrap max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={runSlashCommand}
        >
          <span className="truncate">
            {parsed.question.length > 0 ? "Ask in side chat" : "Open side chats"}
          </span>
        </Button>
      </div>
    </div>
  );
}
