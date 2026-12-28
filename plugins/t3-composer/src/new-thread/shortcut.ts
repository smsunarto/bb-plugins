import { experimental_useCommandShortcut as useCommandShortcut } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect, useRef } from "react";

const shortcutEvent = "t3-composer:new-thread-shortcut";
const announce = () => window.dispatchEvent(new Event(shortcutEvent + "-changed"));

/**
 * Tells other plugins' New thread buttons which shortcut opens the popup, since
 * the SDK shows a plugin only its own commands' shortcuts. While mounted, it
 * fills `detail.shortcut` of each `t3-composer:new-thread-shortcut` event, with
 * null when the command is unbound. `t3-composer:new-thread-shortcut-changed`
 * says to ask again: once on mount, on each rebind and on unmount.
 * gtd-sidebar's lib/new-thread.ts reads both.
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
    window.addEventListener(shortcutEvent, reply);
    return () => {
      window.removeEventListener(shortcutEvent, reply);
      announce();
    };
  }, []);
  useLayoutEffect(() => {
    answer.current = label && ariaKeyShortcuts ? { label, ariaKeyShortcuts } : null;
    announce();
  }, [label, ariaKeyShortcuts]);
}
