import { experimental_useCommandShortcut as useCommandShortcut } from "@get-bb/plugin-sdk/app";
import { useLayoutEffect } from "react";

const shortcutEvent = "t3-composer:new-thread-shortcut";
const changedEvent = "t3-composer:new-thread-shortcut-changed";

/**
 * Tells other plugins' New thread buttons which shortcut opens the popup, since
 * the SDK shows a plugin only its own commands' shortcuts. While mounted, it
 * fills `detail.shortcut` of each `t3-composer:new-thread-shortcut` event, with
 * null when the command is unbound. `t3-composer:new-thread-shortcut-changed`
 * says to ask again: on mount, rebind and unmount. gtd-sidebar's
 * lib/new-thread.ts reads both.
 */
export function usePublishNewThreadShortcut() {
  const shortcut = useCommandShortcut("new-thread");
  useLayoutEffect(() => {
    // One object per binding, so a reader can compare answers by identity.
    const presentation = shortcut && {
      label: shortcut.label,
      ariaKeyShortcuts: shortcut.ariaKeyshortcuts,
    };
    function answer(event: Event) {
      if (event instanceof CustomEvent && event.detail) event.detail.shortcut = presentation;
    }
    window.addEventListener(shortcutEvent, answer);
    window.dispatchEvent(new Event(changedEvent));
    return () => {
      window.removeEventListener(shortcutEvent, answer);
      window.dispatchEvent(new Event(changedEvent));
    };
  }, [shortcut]);
}
