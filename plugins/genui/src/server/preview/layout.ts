// Runs inside Chromium without references to the plugin or the user's BB.
// Flag suspicious geometry for review. Local scrolling and ellipses are fine.
export async function inspectLayout() {
  await document.fonts.ready;
  await Promise.all(
    [...document.images].slice(0, 32).map((image) => image.decode().catch(() => {})),
  );
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  const root = document.documentElement;
  const width = root.clientWidth;
  const height = Math.ceil(
    Math.max(document.body?.scrollHeight ?? 0, root.getBoundingClientRect().height),
  );
  const layout: string[] = [];
  if (root.scrollWidth > width + 1)
    layout.push(`Horizontal overflow by ${root.scrollWidth - width}px`);
  const labels: DOMRect[] = [];

  // Keep callbacks anonymous. A nested named function captures the
  // bundler's name helper, which doesn't exist in Playwright's page.
  const elements = document.querySelectorAll("body *");
  Array.from({ length: Math.min(4000, elements.length) }, (_, index) => elements[index])
    .filter((element) => !element.closest("[hidden],[aria-hidden=true]"))
    .some((element) => {
      const rect = element.getBoundingClientRect();
      if (Math.min(rect.width, rect.height) <= 0) return false;
      const style = getComputedStyle(element);
      if (style.visibility !== "visible" || style.opacity === "0") return false;
      const label = (
        element.getAttribute("aria-label") ||
        element.textContent?.trim() ||
        element.tagName
      ).slice(0, 48);
      if (element instanceof HTMLImageElement && !element.naturalWidth) {
        layout.push(`Image unavailable: ${element.alt.slice(0, 48)}`);
      } else if (element.matches("svg text") && labels.length < 150) {
        if (
          labels.some(
            (other) =>
              rect.left < other.right - 1 &&
              rect.right > other.left + 1 &&
              rect.top < other.bottom - 1 &&
              rect.bottom > other.top + 1,
          )
        )
          layout.push(`Overlapping SVG text: ${label}`);
        labels.push(rect);
      } else if (
        width <= 480 &&
        element.matches("button,select,input:not([type=hidden]),[role=button]") &&
        Math.min(rect.width, rect.height) < 43.5
      ) {
        layout.push(
          `Small touch target (${Math.round(rect.width)}×${Math.round(rect.height)}): ${label}`,
        );
      } else if (
        element.children.length === 0 &&
        element.scrollWidth > element.clientWidth + 1 &&
        style.textOverflow !== "ellipsis" &&
        ["clip", "hidden"].includes(style.overflowX)
      ) {
        layout.push(`Clipped text: ${label}`);
      }
      return layout.length >= 12;
    });
  return { width, height, layout };
}
