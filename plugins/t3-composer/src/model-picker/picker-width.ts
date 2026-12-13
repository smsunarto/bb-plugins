interface Pick {
  providerId: string;
  modelId: string;
  level?: string | null;
  tier?: string | null;
  name?: string;
  effort?: string;
}

/** Only the loading control consumes the reservation. Observe laid-out
 * content so a constrained or renamed selection can replace the estimate. */
export function observePickerWidth(slot: HTMLElement, pick: Pick, loading: boolean) {
  const form = slot.closest("[data-t3-composer]");
  if (!form || typeof ResizeObserver === "undefined") return;
  let width = 0;
  const observer = new ResizeObserver((entries) => {
    const button = slot.querySelector("[data-t3-reserve], button");
    if (!button) return;
    width = entries.find((entry) => entry.target === form)?.contentRect.width ?? width;
    if (!width) return;
    const style = getComputedStyle(button);
    const touch = matchMedia("(pointer: coarse)").matches;
    const key =
      "t3-picker:" +
      JSON.stringify([
        pick.providerId,
        pick.modelId,
        pick.level,
        pick.tier,
        width,
        touch,
        style.font,
      ]);
    if (!loading) {
      const measured = entries.find((entry) => entry.target === slot)?.contentRect.width;
      if (!measured) return;
      try {
        sessionStorage.setItem(
          key,
          JSON.stringify({ name: pick.name, effort: pick.effort, width: measured }),
        );
      } catch {
        /* Storage is optional. */
      }
      return;
    }
    let reserved: number | undefined;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (
        saved &&
        (!pick.name || saved.name === pick.name) &&
        (!pick.effort || saved.effort === pick.effort) &&
        Number.isFinite(saved.width)
      )
        reserved = saved.width;
    } catch {
      /* Estimate when storage is unavailable. */
    }
    if (!reserved) slot.style.removeProperty("--t3-picker-width");
    if (reserved) slot.style.setProperty("--t3-picker-width", reserved + "px");
  });
  observer.observe(form);
  if (!loading) observer.observe(slot);
  return () => {
    observer.disconnect();
    slot.style.removeProperty("--t3-picker-width");
  };
}
