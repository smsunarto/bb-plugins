import { useSyncExternalStore } from "react";

// The browser may stop sending requests before BB notices its socket dropping.
function subscribe(changed: () => void) {
  window.addEventListener("offline", changed);
  window.addEventListener("online", changed);
  return () => {
    window.removeEventListener("offline", changed);
    window.removeEventListener("online", changed);
  };
}

export const useOnline = () => useSyncExternalStore(subscribe, () => navigator.onLine);
