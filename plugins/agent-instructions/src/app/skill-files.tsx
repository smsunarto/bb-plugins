import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import { useState } from "react";
import { cn } from "@bb-plugins/ui/utils";
import { ICON } from "./icons.tsx";
import { Search, SCROLL, useGo } from "./page.tsx";
import type { Route } from "./routes.ts";

/** A phone has no sidebar beside the page, so a skill's other files open from a bar above it. */
export function SkillFiles({
  files,
  current,
  route,
}: {
  files: readonly string[];
  current: string;
  route: (path: string) => Route;
}) {
  const go = useGo();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  if (files.length < 2) return null;
  // Every path starts with the skill's own folder, which the title bar already names.
  const root = /^(?:.*\/)?skills\/[^/]+\//.exec(current)?.[0].length ?? 0;
  const wanted = query.trim().toLowerCase();
  const shown = files
    .filter((path) => path.toLowerCase().includes(wanted))
    .toSorted(
      (a, b) =>
        Number(b.slice(root) === "SKILL.md") - Number(a.slice(root) === "SKILL.md") ||
        a.localeCompare(b),
    );
  return (
    <div className="shrink-0 border-b border-border md:hidden">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger className="flex min-h-11 w-full cursor-pointer items-center gap-2 px-4 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <Icon name={ICON.doc} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate" title={current}>
            {current.slice(root)}
          </span>
          <Icon name="ChevronDown" className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </PopoverTrigger>
        <PopoverContent align="start" className="flex max-h-[70vh] flex-col gap-2 p-3">
          <Search label="Find a file" value={query} onChange={setQuery} className="flex-none" />
          <ul className={cn("-mx-3 min-h-0 flex-1", SCROLL)}>
            {shown.map((path) => (
              <li key={path}>
                <button
                  type="button"
                  aria-current={path === current ? "page" : undefined}
                  onClick={() => {
                    setOpen(false);
                    go(route(path));
                  }}
                  className="flex min-h-11 w-full cursor-pointer items-center px-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-state-active"
                >
                  <span className="truncate">{path.slice(root)}</span>
                </button>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  );
}
