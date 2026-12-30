/**
 * bb 0.52.1's footer item and its details, as far as focus goes: which element
 * `dismiss` focuses, and when (usePluginSidebarFooterDisclosure). footer-text.test.tsx
 * bundles this page for Chromium, with the plugin's real store, chip and script.
 * `?folded` has no room for the chip, so only the details' owner is on the page.
 */
import { useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { mountFooterText, RESET_ICON } from "../../src/app/footer-text.ts";
import { createResetChip } from "../../src/app/reset-chip.tsx";
import { createResetDetails } from "../../src/app/reset-details.tsx";
import { createResetStore } from "../../src/app/reset-store.ts";

const store = createResetStore();
const Chip = createResetChip(store);
const Details = createResetDetails(store);
const isFolded = location.search === "?folded";

function FooterPage() {
  const [isOpen, setOpen] = useState(false);
  const [isRestoring, setRestoring] = useState(false);
  const dismiss = useCallback(() => {
    if (isOpen) setRestoring(true);
    setOpen(false);
  }, [isOpen]);
  useLayoutEffect(() => {
    if (!isRestoring || isOpen) return;
    (document.getElementById("chip") ?? document.getElementById("sidebar-footer-more"))?.focus();
  }, [isOpen, isRestoring]);
  const toggle = () => (isOpen ? dismiss() : setOpen(true));
  return (
    <>
      <textarea id="composer" />
      {isOpen && (
        <section id="details">
          <Details dismiss={dismiss} />
        </section>
      )}
      <ul data-sidebar="menu">
        {isFolded ? (
          <button id="entry" aria-label="Codex reset" onClick={toggle} />
        ) : (
          <li data-footer-item="plugin:usage-bar/codex-reset">
            <button id="chip" data-sidebar="menu-button" aria-label="Codex reset" onClick={toggle}>
              <span data-icon={RESET_ICON} data-icon-root="" aria-hidden="true">
                <Chip />
              </span>
            </button>
          </li>
        )}
        <li>
          <button id="sidebar-footer-more" aria-label="More footer actions" />
        </li>
      </ul>
    </>
  );
}

const { signal } = new AbortController();
mountFooterText(document, store, signal);
store.start(document, signal);
createRoot(document.getElementById("root")!).render(<FooterPage />);
