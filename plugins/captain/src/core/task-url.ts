import { z } from "zod";

export function linearUrl(value: string | null | undefined): string | null {
  if (
    !value ||
    value.length > 2048 ||
    !/^https:\/\/linear\.app\//iu.test(value) ||
    /[\s\p{Cc}\\]/u.test(value)
  )
    return null;
  const url = URL.parse(value);
  return url && url.hostname === "linear.app" && url.pathname !== "/" ? value : null;
}

export const taskHref = z.string().refine((value) => linearUrl(value) !== null);
/**
 * A task's page in Linear. Null when it has none to open: a card saved before
 * Captain kept tasks in Linear still names a page of the old local Tasks.
 */
export const taskUrlField = taskHref.nullable().optional().catch(null);

/** Where a task key links to, or null to show it as plain text. */
export const taskLink = (_key: string, href: string | null | undefined) => linearUrl(href);
export const openTitle = (key: string, _href: string) => `Open ${key} in Linear`;
