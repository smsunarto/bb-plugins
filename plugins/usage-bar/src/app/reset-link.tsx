import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { ReactNode } from "react";

/**
 * A link out of the chip's texts. On a phone or any touch screen it is 44px
 * tall on a line of its own, so its tap area covers no other text.
 */
export function ResetLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <UrlLink
      href={href}
      rel="noopener noreferrer"
      className="whitespace-nowrap rounded-sm text-popover-foreground underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:flex max-md:h-11 max-md:w-fit max-md:items-center pointer-coarse:flex pointer-coarse:h-11 pointer-coarse:w-fit pointer-coarse:items-center"
    >
      {children}
    </UrlLink>
  );
}

/** The credit the site asks for wherever its data shows. */
export function SourceCredit() {
  return (
    <span className="max-md:flex max-md:items-center max-md:gap-1 pointer-coarse:flex pointer-coarse:items-center pointer-coarse:gap-1">
      Data: <ResetLink href="https://codex-reset.com/">codex-reset.com</ResetLink>
    </span>
  );
}
