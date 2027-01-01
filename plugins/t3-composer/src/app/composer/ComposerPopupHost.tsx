import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import { useEffect, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { ResponsiveDrawerShell } from "@bb-plugins/ui/responsive-overlay";
import { cn } from "@bb-plugins/ui/utils";

interface ComposerPopupHostProps {
  open: boolean;
  placement: "top" | "bottom";
  label: string;
  interactive: boolean;
  popupKey: string | null;
  popupRef: RefObject<HTMLDivElement | null>;
  composerRef: RefObject<HTMLFormElement | null>;
  onClose(restoreFocus: boolean): void;
  children: ReactNode;
}

export function ComposerPopupHost(props: ComposerPopupHostProps) {
  const { open, label, interactive, popupRef, composerRef, onClose } = props;
  const compact = useIsCompactViewport();
  const drawer = interactive && compact;

  // Keep suggestions inside the editor's DOM and focus scope, but paint them
  // in the top layer outside the dialog or touch sheet's scrollport.
  useLayoutEffect(() => {
    const menu = popupRef.current;
    const form = composerRef.current;
    const popup = form?.closest("[data-t3-new-thread]");
    if (!open || drawer || !menu || !form || !popup) return;
    menu.popover = "manual";
    menu.showPopover();

    const viewport = window.visualViewport;
    const read = () => {
      const rect = form.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const above = rect.top - top;
      const below = bottom - rect.bottom;
      // Prefer opening below the form so the preset controls stay visible.
      // On a low sheet or a very short window use the larger side.
      const flip = above > below && (below < 96 || popup.getBoundingClientRect().top - top > below);
      const gap = 8;
      // An expanded popup leaves no room outside it: cover the half of the form without the caret.
      if (Math.max(above, below) < 200 && rect.height > 400) {
        const selection = window.getSelection();
        const caret = selection?.rangeCount
          ? selection.getRangeAt(0).getBoundingClientRect()
          : null;
        const isLow = !!caret && caret.top > rect.top + rect.height / 2;
        const actionRow = 48;
        return {
          left: rect.left + gap,
          width: rect.width - gap * 2,
          top: isLow ? rect.top + gap + "px" : "auto",
          bottom: isLow ? "auto" : window.innerHeight - rect.bottom + actionRow + "px",
          height: rect.height / 2 - actionRow - gap,
        };
      }
      return {
        left: rect.left,
        width: rect.width,
        top: flip ? "auto" : rect.bottom + gap + "px",
        bottom: flip ? window.innerHeight - rect.top + gap + "px" : "auto",
        height: Math.max(0, (flip ? above : below) - gap * 2),
      };
    };
    const write = (box: ReturnType<typeof read>) => {
      Object.assign(menu.style, {
        position: "fixed",
        margin: "0",
        padding: "0",
        border: "none",
        background: "transparent",
        color: "inherit",
        scrollbarWidth: "none",
        left: box.left + "px",
        width: box.width + "px",
        right: "auto",
        top: box.top,
        bottom: box.bottom,
        maxHeight: box.height + "px",
      });
      menu.style.setProperty("--promptbox-typeahead-max-height", box.height + "px");
    };
    const update = () => write(read());
    const stop = observeSharedResize([form, popup], { read, write });
    popup.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    // The drawer schedules its keyboard inset on the next frame. Queue our
    // measurement behind it, including when scroll and resize arrive together.
    let frame: number | null = null;
    const followDrawer = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };
    viewport?.addEventListener("resize", followDrawer);
    viewport?.addEventListener("scroll", followDrawer);
    return () => {
      stop();
      popup.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", followDrawer);
      viewport?.removeEventListener("scroll", followDrawer);
      if (frame !== null) window.cancelAnimationFrame(frame);
      menu.hidePopover();
      menu.removeAttribute("popover");
      menu.removeAttribute("style");
    };
  }, [composerRef, drawer, open, popupRef]);

  useEffect(() => {
    if (!open || drawer) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (popupRef.current?.contains(event.target)) return;
      if (composerRef.current?.contains(event.target)) return;
      onClose(false);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [composerRef, drawer, onClose, open, popupRef]);

  const content = <ComposerPopupContent {...props} drawer={drawer} />;

  if (drawer) {
    return (
      <ResponsiveDrawerShell
        open={open}
        srLabel={label}
        onOpenChange={(next) => {
          if (!next) onClose(false);
        }}
        onAfterCloseAutoFocus={() => onClose(true)}
        contentClassName="p-0"
      >
        {content}
      </ResponsiveDrawerShell>
    );
  }
  return open ? content : null;
}

function ComposerPopupContent({
  open,
  drawer,
  placement,
  label,
  interactive,
  popupKey,
  popupRef,
  children,
}: ComposerPopupHostProps & { drawer: boolean }) {
  useEffect(() => {
    if (!open || !interactive) return;
    const frame = window.requestAnimationFrame(() => {
      const firstInput = popupRef.current?.querySelector<HTMLElement>(
        'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex="0"]',
      );
      firstInput?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- popupKey re-focuses the first field when another popup replaces this one.
  }, [interactive, open, popupKey, popupRef]);
  return (
    <div
      ref={popupRef}
      data-promptbox-typeahead-menu=""
      role={interactive && !drawer ? "dialog" : undefined}
      aria-label={interactive ? label : undefined}
      className={
        drawer
          ? undefined
          : cn(
              "absolute -left-px -right-px z-20",
              placement === "top" ? "bottom-full mb-2" : "top-full mt-2",
            )
      }
    >
      {children}
    </div>
  );
}
