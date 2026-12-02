import { toast } from "sonner";
import { haptic } from "@bb-plugins/ui/lib/native-shell";

/**
 * Report a failed task write in bb's own error toast, which owns the enter,
 * exit, swipe-to-dismiss, stacking and placement beside every other bb toast.
 * On the phone shell the warning haptic fires in the same frame.
 */
export function showTaskError(message: string): void {
  haptic("warning");
  toast.error(message);
}
