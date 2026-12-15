// Both Inbox surfaces share one ticker, independent of source refreshes.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: number;

function tick() {
  const next = Date.now();
  if (next <= now) return;
  now = next;
  listeners.forEach((notify) => notify());
}

export function subscribeClock(notify: () => void) {
  if (!listeners.size) {
    tick();
    timer = window.setInterval(tick, 15000);
    window.addEventListener("focus", tick);
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    }
  };
}

export const clockSnapshot = () => now;
