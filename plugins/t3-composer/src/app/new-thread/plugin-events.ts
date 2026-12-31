import { experimental_useCommandShortcut as useCommandShortcut } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useRef } from "react";
import { shared } from "../window";

// The window events that let other plugins use the New thread popup. gtd-sidebar's
// lib/new-thread.ts is their other side. Inside this plugin, use `shared.popup` instead.

const OPEN = "t3-composer:new-thread";
const SHORTCUT = "t3-composer:new-thread-shortcut";
const announce = () => window.dispatchEvent(new Event(SHORTCUT + "-changed"));

/**
 * Opens the popup for a cancelable `t3-composer:new-thread` event, whose `detail` names the
 * project and the button that asked. An event left as it is says to open the New thread page.
 */
export function useOpenOnRequest() {
  useLayoutEffect(() => {
    function open(event: Event) {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      const { projectId, opener } = event.detail;
      if (shared.popup.host.current?.open({ projectId, opener })) event.preventDefault();
    }
    window.addEventListener(OPEN, open);
    return () => window.removeEventListener(OPEN, open);
  }, []);
}

/**
 * Tells other plugins' New thread buttons which shortcut opens the popup, since
 * the SDK shows a plugin only its own commands' shortcuts. While mounted, it
 * fills `detail.shortcut` of each `t3-composer:new-thread-shortcut` event, with
 * null when the command is unbound. `t3-composer:new-thread-shortcut-changed`
 * says to ask again: once on mount, on each rebind and on unmount.
 */
export function usePublishNewThreadShortcut() {
  // bb rebuilds this object on every command change, so compare its strings.
  const { label, ariaKeyshortcuts: ariaKeyShortcuts } = useCommandShortcut("new-thread") ?? {};
  // One object per binding, so a reader can compare answers by identity.
  const answer = useRef<{ label: string; ariaKeyShortcuts: string } | null>(null);
  useLayoutEffect(() => {
    function reply(event: Event) {
      (event as CustomEvent).detail.shortcut = answer.current;
    }
    window.addEventListener(SHORTCUT, reply);
    return () => {
      window.removeEventListener(SHORTCUT, reply);
      announce();
    };
  }, []);
  useLayoutEffect(() => {
    answer.current = label && ariaKeyShortcuts ? { label, ariaKeyShortcuts } : null;
    announce();
  }, [label, ariaKeyShortcuts]);
}
