/**
 * bb 0.52.1's footer item and its details, as far as focus goes: which element
 * `dismiss` focuses, and when (usePluginSidebarFooterDisclosure). footer-text.test.tsx
 * bundles this page for Chromium, with the plugin's real store, chip and script.
 * With `?folded` the item is in the More menu instead of the row. The menu is the
 * kit's, which is bb's own, a drawer on a phone.
 */
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createFooterText, RESET_ICON } from "../../src/app/footer-text.ts";
import { createResetChip } from "../../src/app/reset-chip.tsx";
import { createResetDetails } from "../../src/app/reset-details.tsx";
import { createResetStore } from "../../src/app/reset-store.ts";

const store = createResetStore();
const footer = createFooterText(store);
const Chip = createResetChip(store, footer.lend);
const Details = createResetDetails(store);
const isFolded = location.search === "?folded";
const icon = (
  <span data-icon={RESET_ICON} data-icon-root="" aria-hidden="true">
    <Chip />
  </span>
);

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
        {!isFolded && (
          <li data-footer-item="plugin:usage-bar/codex-reset">
            <button id="chip" data-sidebar="menu-button" aria-label="Codex reset" onClick={toggle}>
              {icon}
            </button>
          </li>
        )}
        <li>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button id="sidebar-footer-more" aria-label="More footer actions" />
            </DropdownMenuTrigger>
            <DropdownMenuContent mobileTitle="More footer actions">
              {isFolded && (
                <>
                  <DropdownMenuItem id="entry" onSelect={toggle}>
                    {icon}
                    Codex reset
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem id="customize">Customize footer</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </li>
      </ul>
    </>
  );
}

const script = new AbortController();
const { signal } = script;
// The test ends the content script while the page stays.
Object.assign(globalThis, { stopScript: () => script.abort() });
footer.start(document, signal);
store.start(document, signal);
createRoot(document.getElementById("root")!).render(<FooterPage />);
