import { useComposer } from "@get-bb/plugin-sdk/app";
import { useEffect, useRef } from "react";
import { haptic } from "@bb-plugins/ui/lib/native-shell";

/**
 * Plays a light native haptic when a composer starts sending, the way a
 * message app answers the send tap. Mounted as a bare composer banner that
 * renders nothing, so it sees the composer's `isSubmitting` without drawing.
 *
 * Routed through the shared `native-shell` bridge helper. Outside the mobile
 * app there is no bridge and nothing happens. The device's Settings → This
 * device → Haptics switch still applies.
 */
export function SendHaptic() {
  useSendHaptic(useComposer().isSubmitting);
  return null;
}

export function useSendHaptic(isSubmitting: boolean) {
  const wasSubmitting = useRef(isSubmitting);
  useEffect(() => {
    if (isSubmitting && !wasSubmitting.current) haptic("light");
    wasSubmitting.current = isSubmitting;
  }, [isSubmitting]);
}
