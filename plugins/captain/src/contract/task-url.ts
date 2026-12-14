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

export function taskDetailUrl(key: string) {
  return "/plugins/scott-tasks/tasks/task/" + encodeURIComponent(key);
}
export const taskHref = z
  .string()
  .refine(
    (value) => /^\/plugins\/scott-tasks\/[^\s\\]+$/u.test(value) || linearUrl(value) !== null,
  );
export const taskUrlField = taskHref.nullable().optional();

// Older v1 payloads omit this field. Native producers always send explicit null for missing links.
export function taskLink(key: string, href: string | null | undefined) {
  return href === undefined ? taskDetailUrl(key) : (taskHref.safeParse(href).data ?? null);
}
export function openTitle(key: string, href: string) {
  return `Open ${key} in ${linearUrl(href) ? "Linear" : "Tasks"}`;
}
