import { memo } from "react";
import { experimental_Icon as RegistryIcon } from "@get-bb/plugin-sdk/app";
import { CompactButton as Button } from "@bb-plugins/ui/button";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import { focusComposeEditorWithKeyboard } from "../../lib/compose-keyboard";

/** Marks the pill; `new-thread-fab-style.ts` hides bb's New thread row while it shows. */
export const NEW_THREAD_FAB_ATTRIBUTE = "data-gtd-new-thread-fab";

/**
 * The phone drawer's New thread: a light pill floating over the list's
 * bottom-right corner, in reach of the thumb, lifted clear of the home
 * indicator when the theme runs the list under it. It replaces bb's New thread
 * navigation row. A tap ticks (BB's iOS app plays the haptic, honoring
 * the device's Haptics switch), opens the composer, and brings up the
 * keyboard in it.
 */
export const NewThreadFab = memo(function NewThreadFab({ onPress }: { onPress: () => void }) {
  return (
    <Button
      {...{ [NEW_THREAD_FAB_ATTRIBUTE]: "" }}
      variant="ghost"
      aria-label="New thread"
      onClick={(event) => {
        haptic("selection");
        focusComposeEditorWithKeyboard(event.currentTarget.ownerDocument);
        onPress();
      }}
      className="absolute right-3 bottom-[calc(var(--sidebar-list-bottom-inset,0px)+0.5rem)] z-10 h-12 gap-2 rounded-full !bg-foreground px-5 text-[15px] font-semibold !text-background shadow-lg transition-transform active:scale-[0.97] [&_[data-icon-root]]:size-5"
    >
      <RegistryIcon name="Edit" aria-hidden />
      New
    </Button>
  );
});
