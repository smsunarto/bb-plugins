// The SDK has no cross-plugin command invocation. Only a mounted overlay
// cancels this event, so the normal action survives disable and reload.
export function requestNewThread(
  projectId: string | null,
  fallback: () => void,
  opener?: HTMLElement | null,
) {
  if (
    typeof window === "undefined" ||
    window.dispatchEvent(
      new CustomEvent("t3-composer:new-thread", {
        cancelable: true,
        detail: { projectId, opener },
      }),
    )
  )
    fallback();
}
