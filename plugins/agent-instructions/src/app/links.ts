import type { CatalogListing } from "../contract/catalog.ts";
import type { Route } from "./routes.ts";

/** The file a relative link in `from` names, or null when it leaves the folder `from` is under. */
export function linkedPath(from: string, href: string): string | null {
  const folder = from.split("/").slice(0, -1);
  let path: string;
  try {
    path = decodeURIComponent(href.replace(/[?#].*/s, ""));
  } catch {
    return null;
  }
  if (path === "" || path.startsWith("/")) return null;
  for (const part of path.split("/")) {
    if (part === "..") {
      if (folder.pop() === undefined) return null;
    } else if (part !== "" && part !== ".") folder.push(part);
  }
  return folder.join("/");
}

/** The skill file a link in `from` opens. bb puts AGENTS.md and `skills/` in one folder. */
export function skillLink(
  catalog: CatalogListing | undefined,
  from: string,
  href: string,
): Route | null {
  const [, name, path] = /^skills\/([^/]+)\/(.+)$/.exec(linkedPath(from, href) ?? "") ?? [];
  const skill = catalog?.skills.find((entry) => entry.name === name);
  return skill?.files.some((file) => file.path === path)
    ? { page: "skill", name: skill.name, path: path! }
    : null;
}
