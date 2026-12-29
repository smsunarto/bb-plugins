import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import type { CatalogListing } from "../catalog/contract.ts";
import type { DocumentMetadata } from "../documents/model.ts";
import type { Plugin } from "../prompts/shared/schema.ts";
import { useIssues } from "./attention.ts";
import { useCatalog, useMcp, usePlugins, useRules, useSources, type McpState } from "./data.ts";
import { Hint } from "./hint.tsx";
import { ICON } from "./icons.tsx";
import { PageLink, Search, TOUCH } from "./page.tsx";
import { checkoutOf, documentSource, NEW_RULE, noteTool, type Route } from "./routes.ts";
import { useRpcQuery } from "./rpc.ts";

const ROW = "min-h-7 max-md:min-h-11 pointer-coarse:min-h-11";
/** How many projects, plugins or skills show before "N more". */
const SHORT = 4;
const SHORT_FILES = 40;

/** Which branches are open, kept for the next visit. An unset branch opens for what it holds. */
const STORE = "agent-instructions:open";
let opened: Readonly<Record<string, boolean>> = (() => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    return typeof stored === "object" && stored !== null ? (stored as Record<string, boolean>) : {};
  } catch {
    return {};
  }
})();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
function setOpened(id: string, open: boolean): void {
  opened = { ...opened, [id]: open };
  try {
    localStorage.setItem(STORE, JSON.stringify(opened));
  } catch {
    // Private browsing keeps the choice for this visit only.
  }
  for (const listener of listeners) listener();
}
const useOpened = (id: string, otherwise: boolean): boolean =>
  useSyncExternalStore(subscribe, () => opened[id] ?? otherwise);

/** One line of the tree. The link covers the row, under any control that sits on it. */
function Row({
  icon,
  tone,
  label,
  route,
  current = false,
  expanded,
  onToggle,
  end,
  plain = false,
}: {
  icon?: string;
  tone?: string;
  label: string;
  route?: Route;
  current?: boolean;
  expanded?: boolean | undefined;
  onToggle?: () => void;
  end?: ReactNode;
  /** A nested row without an icon. */
  plain?: boolean;
}) {
  return (
    <div
      className={cn(
        "relative flex min-w-0 items-center gap-2 rounded-md px-2 text-sm text-foreground hover:bg-state-hover",
        ROW,
        current && "bg-state-active hover:bg-state-active",
      )}
    >
      {route === undefined ? (
        <button
          type="button"
          aria-label={label}
          aria-expanded={expanded}
          onClick={onToggle}
          className="absolute inset-0 cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      ) : (
        <PageLink
          route={route}
          label={label}
          current={current}
          className="absolute inset-0 rounded-md"
        />
      )}
      {icon !== undefined && (
        <Icon
          name={icon}
          className={cn(
            "size-3.5 shrink-0",
            tone ?? (current ? "text-foreground" : "text-muted-foreground"),
          )}
          aria-hidden
        />
      )}
      <span
        className={cn("min-w-0 truncate", plain && !current && "text-foreground/80")}
        title={label}
      >
        {label}
      </span>
      {expanded !== undefined &&
        (route === undefined ? (
          <Chevron open={expanded} />
        ) : (
          <button
            type="button"
            aria-label={expanded ? `Close ${label}` : `Open ${label}`}
            aria-expanded={expanded}
            onClick={onToggle}
            className={cn(
              "relative z-10 -ml-1.5 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring",
              TOUCH,
            )}
          >
            <Chevron open={expanded} />
          </button>
        ))}
      {end !== undefined && <span className="ml-auto flex shrink-0 items-center">{end}</span>}
    </div>
  );
}

const Chevron = ({ open }: { open: boolean }) => (
  <Icon
    name={open ? "ChevronDown" : "ChevronRight"}
    className="size-3 shrink-0 text-muted-foreground"
    aria-hidden
  />
);

/** A row that opens to show what it holds. `lines` draws a guide beside rows without icons. */
function Branch({
  id,
  holds,
  lines = false,
  children,
  ...row
}: {
  id: string;
  icon?: string;
  label: string;
  route?: Route;
  current?: boolean;
  end?: ReactNode;
  plain?: boolean;
  /** The open page is somewhere inside. */
  holds: boolean;
  lines?: boolean;
  children: () => ReactNode;
}) {
  const open = useOpened(id, holds);
  return (
    <li>
      <Row {...row} expanded={open} onToggle={() => setOpened(id, !open)} />
      {open && (
        <ul
          className={cn(
            "flex flex-col gap-px pt-px",
            lines ? "ml-[0.9375rem] border-l border-border pl-1.5" : "pl-4",
          )}
        >
          {children()}
        </ul>
      )}
    </li>
  );
}

const Leaf = (props: Parameters<typeof Row>[0]) => (
  <li>
    <Row {...props} />
  </li>
);

function Section({
  id,
  label,
  actions,
  children,
}: {
  id: string;
  label: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const open = useOpened(`section:${id}`, true);
  return (
    <section aria-label={label} className="flex flex-col gap-px pt-3">
      <div className={cn("flex items-center gap-1.5 px-2", ROW)}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpened(`section:${id}`, !open)}
          className={cn(
            "flex cursor-pointer items-center gap-1.5 rounded-sm text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
            TOUCH,
          )}
        >
          {label}
          <Chevron open={open} />
        </button>
        <span className="flex-1" />
        {actions}
      </div>
      {open && <ul className="flex flex-col gap-px">{children}</ul>}
    </section>
  );
}

/** The first few items, plus the open one, until "N more" is pressed. */
function Some<T>({
  id,
  items,
  limit = SHORT,
  isCurrent,
  children,
}: {
  id: string;
  items: readonly T[];
  limit?: number;
  isCurrent: (item: T) => boolean;
  children: (item: T) => ReactNode;
}) {
  const all = useOpened(`all:${id}`, false);
  const shown =
    all || items.length <= limit + 1
      ? items
      : items.filter((item, index) => index < limit || isCurrent(item));
  const rest = items.length - shown.length;
  return (
    <>
      {shown.map(children)}
      {(rest > 0 || (all && items.length > limit + 1)) && (
        <li>
          <button
            type="button"
            onClick={() => setOpened(`all:${id}`, !all)}
            className={cn(
              "flex w-full cursor-pointer items-center rounded-md px-2 pl-[1.875rem] text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              ROW,
            )}
          >
            {rest > 0 ? `${rest} more` : "Show fewer"}
          </button>
        </li>
      )}
    </>
  );
}

const Waiting = () => (
  <li className={cn("flex items-center px-2", ROW)} aria-busy="true" aria-label="Loading">
    <Skeleton className="h-3 w-3/5" />
  </li>
);

/** A list that is on its way, or that could not be read, with Retry. Nothing once it is there. */
function Unread({
  read,
  what,
}: {
  read: { data: unknown; isError: boolean; isFetching: boolean; refetch: () => unknown };
  what: string;
}) {
  if (!read.isError || read.isFetching) return read.data === undefined ? <Waiting /> : null;
  return (
    <li>
      <button
        type="button"
        onClick={() => void read.refetch()}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
          ROW,
        )}
      >
        <span className="min-w-0 flex-1 truncate" title={what}>
          {what}
        </span>
        <span className="shrink-0 font-medium">Retry</span>
      </button>
    </li>
  );
}

/** A folder's own files first, then its folders, as `{ name, path }` and nested folders. */
interface Folder {
  files: { name: string; path: string }[];
  folders: { name: string; path: string; inside: Folder }[];
}
export function folderOf(paths: readonly string[], prefix = ""): Folder {
  const files: Folder["files"] = [];
  const inside = new Map<string, string[]>();
  for (const path of paths) {
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) files.push({ name: rest, path });
    else {
      const name = rest.slice(0, slash);
      inside.set(name, [...(inside.get(name) ?? []), path]);
    }
  }
  const first = (name: string) => (name === "SKILL.md" ? 0 : 1);
  files.sort((a, b) => first(a.name) - first(b.name) || a.name.localeCompare(b.name));
  return {
    files,
    folders: [...inside]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, own]) => ({
        name,
        path: `${prefix}${name}/`,
        inside: folderOf(own, `${prefix}${name}/`),
      })),
  };
}

export function FolderRows({
  id,
  folder,
  route,
  current,
}: {
  id: string;
  folder: Folder;
  route: (path: string) => Route;
  current: string | null;
}) {
  return (
    <>
      <Some
        id={id}
        items={folder.files}
        limit={SHORT_FILES}
        isCurrent={({ path }) => path === current}
      >
        {({ name, path }) => (
          <Leaf key={path} plain label={name} route={route(path)} current={path === current} />
        )}
      </Some>
      {folder.folders.map(({ name, path, inside }) => (
        <Branch
          key={path}
          id={`${id}/${path}`}
          plain
          lines
          label={name}
          holds={current?.startsWith(path) === true}
        >
          {() => (
            <FolderRows id={`${id}/${path}`} folder={inside} route={route} current={current} />
          )}
        </Branch>
      ))}
    </>
  );
}

/** A skill: one row while SKILL.md is all it has, else its files under it. */
function SkillBranch({
  id,
  name,
  files,
  root = "",
  toFile,
  open,
}: {
  id: string;
  name: string;
  files: readonly string[];
  /** The skill's folder, ending in a slash, when `files` start with it. */
  root?: string;
  toFile: (path: string) => Route;
  /** The open file, when it is one of this skill's. */
  open: string | null;
}) {
  const row = { icon: ICON.skill, label: name, route: toFile(`${root}SKILL.md`) };
  if (files.length <= 1) return <Leaf {...row} current={open !== null} />;
  return (
    <Branch id={id} {...row} lines holds={open !== null}>
      {() => <FolderRows id={id} folder={folderOf(files, root)} route={toFile} current={open} />}
    </Branch>
  );
}

function SkillRows({ catalog, route }: { catalog: CatalogListing; route: Route }) {
  const open = route.page === "skill" ? route.name : null;
  return (
    <Some id="skills" items={catalog.skills} limit={8} isCurrent={({ name }) => name === open}>
      {(skill) => (
        <SkillBranch
          key={skill.name}
          id={`skill:${skill.name}`}
          name={skill.name}
          files={skill.files.map(({ path }) => path)}
          toFile={(path) => ({ page: "skill", name: skill.name, path })}
          open={route.page === "skill" && skill.name === open ? route.path : null}
        />
      )}
    </Some>
  );
}

const SKILL_FILE = /^(.*\/skills\/([^/]+)\/)SKILL\.md$/;

function ProjectRows({
  project,
  route,
}: {
  project: DocumentMetadata["projects"][number];
  route: Route;
}) {
  const asked =
    (route.page === "project" || route.page === "project-file") && route.projectId === project.id
      ? route.sourceId
      : null;
  const checkout = checkoutOf(project, asked);
  const source = checkout === undefined ? null : documentSource(project.id, checkout);
  const files = useRpcQuery("documentFiles", source ?? documentSource(project.id, NO_CHECKOUT), {
    enabled: source !== null && checkout?.connected === true,
    staleTime: 30_000,
  });
  const merge = useRpcQuery("mergeState", source ?? documentSource(project.id, NO_CHECKOUT), {
    enabled: source !== null && checkout?.connected === true,
    staleTime: 30_000,
  });
  if (checkout === undefined) return <Note>No checkout</Note>;
  if (!checkout.connected) return <Note>{`${checkout.hostName} is offline`}</Note>;
  if (files.data === undefined) return <Unread read={files} what="Could not read it" />;
  const missing = new Set(files.data.missing);
  const listed = files.data.files.filter((path) => !missing.has(path));
  const open = route.page === "project-file" ? route.path : null;
  const rows = [
    ...listed.filter((path) => !path.includes("/skills/")),
    ...listed.filter((path) => SKILL_FILE.test(path)),
  ];
  const toFile = (path: string): Route => ({
    page: "project-file",
    projectId: project.id,
    sourceId: checkout.id,
    path,
  });
  /** The row that holds a path: a skill's row stands for its whole folder. */
  const holds = (path: string) =>
    open !== null && (path === open || open.startsWith(SKILL_FILE.exec(path)?.[1] ?? "\0"));
  if (rows.length === 0) return <Note>No files yet</Note>;
  return (
    <Some id={`project:${project.id}`} items={rows} limit={12} isCurrent={holds}>
      {(path) => {
        const [, root, skill] = SKILL_FILE.exec(path) ?? [];
        if (root !== undefined && skill !== undefined)
          return (
            <SkillBranch
              key={path}
              id={`project:${project.id}:${root}`}
              name={skill}
              root={root}
              files={listed.filter((file) => file.startsWith(root))}
              toFile={toFile}
              open={holds(path) ? open : null}
            />
          );
        return (
          <Leaf
            key={path}
            icon={ICON.doc}
            label={path}
            route={toFile(path)}
            current={path === open}
            {...(path === "CLAUDE.md" && (merge.data?.lines ?? 0) > 0
              ? {
                  end: (
                    <Mark
                      icon={ICON.merge}
                      tone="text-primary"
                      label="Has lines AGENTS.md doesn't"
                    />
                  ),
                }
              : {})}
          />
        );
      }}
    </Some>
  );
}
/** Stands in while a project has no checkout; its query never runs. */
const NO_CHECKOUT = {
  id: "none",
  hostId: "none",
  rootPath: "/",
  hostName: "",
  connected: false,
  isDefault: false,
};

const Note = ({ children }: { children: string }) => (
  <li className={cn("flex items-center px-2 text-xs text-muted-foreground", ROW)}>
    <span className="truncate" title={children}>
      {children}
    </span>
  </li>
);

const Mark = ({ icon, tone, label }: { icon: string; tone: string; label: string }) => (
  <Hint label={label}>
    <span
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- it holds an icon.
      role="img"
      aria-label={label}
      className="relative z-10 flex size-5 items-center justify-center"
    >
      <Icon name={icon} className={cn("size-3.5", tone)} aria-hidden />
    </span>
  </Hint>
);

/** A plugin's tools, then its prompts, then its skills. */
export function pluginEntries(
  plugin: Plugin,
): { icon: string; label: string; route: Route; skill?: string }[] {
  const file = (path: string): Route => ({ page: "plugin-file", pluginId: plugin.id, path });
  return [
    ...plugin.tools.map(({ name }) => ({
      icon: ICON.tool,
      label: name,
      route: { page: "tool", pluginId: plugin.id, tool: name } as Route,
    })),
    ...plugin.files
      .filter(({ kind }) => kind === "prompt")
      .map(({ path }) => ({ icon: ICON.doc, label: path.split("/").at(-1)!, route: file(path) })),
    ...plugin.files
      .filter(({ kind }) => kind === "skill")
      .map(({ path }) => ({
        icon: ICON.skill,
        label: path.split("/").at(-2)!,
        route: file(path),
        skill: path.slice(0, path.lastIndexOf("/") + 1),
      })),
  ];
}

/** A tool's note is another tab of its page, so the tool's row stays marked. */
const sameRoute = (a: Route, b: Route) => {
  const tool = a.page === "plugin-file" ? noteTool(a.path) : null;
  return a.page === "plugin-file" && tool !== null
    ? b.page === "tool" && b.pluginId === a.pluginId && b.tool === tool
    : JSON.stringify(a) === JSON.stringify(b);
};

function McpSection({ mcp, route }: { mcp: McpState; route: Route }) {
  const ready = mcp.movable.filter(({ reason }) => reason === null).length;
  return (
    <Section
      id="mcp"
      label="MCP"
      actions={
        mcp.unavailable === null && (
          <>
            {ready > 0 && (
              <PageLink
                route={{ page: "mcp-move" }}
                current={route.page === "mcp-move"}
                className={cn(
                  "flex h-6 items-center gap-1.5 rounded-md bg-primary/10 px-2 text-xs font-medium text-primary hover:bg-primary/20 aria-[current=page]:bg-primary/20",
                  TOUCH,
                )}
              >
                <Icon name="ArrowRight" className="size-3" aria-hidden />
                Move {ready} to bb
              </PageLink>
            )}
            <Hint label="Add server">
              <PageLink
                route={{ page: "mcp-add" }}
                label="Add server"
                current={route.page === "mcp-add"}
                className={cn(
                  "-mr-1 flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground aria-[current=page]:bg-state-active",
                  TOUCH,
                )}
              >
                <Icon name="Plus" className="size-3.5" aria-hidden />
              </PageLink>
            </Hint>
          </>
        )
      }
    >
      {mcp.loading && <Waiting />}
      {mcp.unavailable !== null &&
        (mcp.retry === null ? (
          <Note>{mcp.unavailable}</Note>
        ) : (
          <Unread
            read={{ data: undefined, isError: true, isFetching: false, refetch: mcp.retry }}
            what="Could not list servers"
          />
        ))}
      {mcp.servers.map((server) => {
        const state = server.enabled ? mcp.health.get(server.id)?.state : undefined;
        const copies = mcp.copies.get(server.slug)?.length ?? 0;
        // A server that does not work matters more than a spare copy.
        const mark =
          state === "sign-in" || state === "unreachable" ? (
            <Mark
              icon="AlertTriangle"
              tone="text-warning"
              label={state === "sign-in" ? "Signed out" : "Does not answer"}
            />
          ) : copies > 0 ? (
            <Mark
              icon={ICON.duplicates}
              tone="text-primary"
              label="Also in an agent's own settings"
            />
          ) : undefined;
        return (
          <Leaf
            key={server.id}
            icon={ICON.mcp}
            label={server.name}
            route={{ page: "mcp", id: server.id }}
            current={route.page === "mcp" && route.id === server.id}
            {...(mark === undefined ? {} : { end: mark })}
          />
        );
      })}
    </Section>
  );
}

/** Every named item, for the phone's search. */
function useEntries() {
  const catalog = useCatalog().data;
  const rules = useRules().data;
  const sources = useSources().data;
  const plugins = usePlugins().data;
  return (mcp: McpState): { icon: string; label: string; route: Route }[] => [
    ...(catalog?.docs ?? []).map(({ id, name }) => ({
      icon: ICON.doc,
      label: catalog!.docs.length === 1 ? "Global AGENTS.md" : name,
      route: { page: "doc", id } as Route,
    })),
    ...(rules?.rules ?? []).map(({ id, name }) => ({
      icon: ICON.rule,
      label: name || "Untitled rule",
      route: { page: "rule", id } as Route,
    })),
    ...(catalog?.skills ?? []).map(({ name }) => ({
      icon: ICON.skill,
      label: name,
      route: { page: "skill", name, path: "SKILL.md" } as Route,
    })),
    ...(sources?.projects ?? []).map(({ id, name }) => ({
      icon: ICON.project,
      label: name,
      route: { page: "project", projectId: id, sourceId: null } as Route,
    })),
    ...(plugins?.plugins ?? []).flatMap(pluginEntries),
    ...mcp.servers.map(({ id, name }) => ({
      icon: ICON.mcp,
      label: name,
      route: { page: "mcp", id } as Route,
    })),
  ];
}

/** The list every page is reached from. `home` is the phone's own first page. */
export function Tree({ route, home = false }: { route: Route; home?: boolean }) {
  const catalog = useCatalog();
  const rules = useRules();
  const sources = useSources();
  const plugins = usePlugins();
  const mcp = useMcp();
  const { issues, loading: checking } = useIssues(mcp);
  const entries = useEntries();
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const here = route.page;
  const go = home
    ? { end: <Icon name="ChevronRight" className="size-3.5 text-muted-foreground" aria-hidden /> }
    : {};
  const docs = catalog.data?.docs ?? [];
  const found =
    home && wanted !== ""
      ? entries(mcp).filter(({ label }) => label.toLowerCase().includes(wanted))
      : null;
  return (
    <nav
      aria-label="Agent instructions"
      data-ai-root
      className="flex min-w-0 flex-col gap-px px-1 pb-6 max-md:px-2"
    >
      {home && (
        <Search
          label="Search"
          value={query}
          onChange={setQuery}
          className="mx-2 my-3 w-auto flex-none"
        />
      )}
      {found !== null ? (
        <ul className="flex flex-col gap-px">
          {found.map(({ icon, label, route: to }) => (
            <Leaf key={JSON.stringify(to)} icon={icon} label={label} route={to} {...go} />
          ))}
          {found.length === 0 &&
            (mcp.loading ||
            [catalog, rules, sources, plugins].some(({ isPending }) => isPending) ? (
              <Waiting />
            ) : (
              <Note>Nothing matches</Note>
            ))}
        </ul>
      ) : (
        <>
          <ul className="flex flex-col gap-px">
            <Leaf
              icon={ICON.preview}
              label="Preview"
              route={{ page: "preview" }}
              current={here === "preview" || (here === "home" && !home)}
              {...go}
            />
            <Leaf
              icon={ICON.duplicates}
              label="Duplicates"
              route={{ page: "duplicates" }}
              current={here === "duplicates"}
              {...go}
            />
            <Leaf
              icon={ICON.deleted}
              label="Recently deleted"
              route={{ page: "deleted" }}
              current={here === "deleted"}
              {...go}
            />
            {issues.length > 0 || here === "attention" ? (
              <Leaf
                icon={ICON.attention}
                tone={issues.length > 0 ? "text-warning" : "text-muted-foreground"}
                label="Needs attention"
                route={{ page: "attention" }}
                current={here === "attention"}
                end={
                  <span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    {issues.length === 0 && checking ? (
                      <Skeleton className="h-3 w-3" />
                    ) : (
                      issues.length
                    )}
                    {go.end}
                  </span>
                }
              />
            ) : null}
          </ul>
          <Section id="yours" label="Yours">
            {docs.length > 1 ? (
              <Branch
                id="docs"
                icon={ICON.doc}
                label="Global AGENTS.md"
                lines
                holds={here === "doc"}
              >
                {() =>
                  docs.map(({ id, name }) => (
                    <Leaf
                      key={id}
                      plain
                      label={name}
                      route={{ page: "doc", id }}
                      current={route.page === "doc" && route.id === id}
                    />
                  ))
                }
              </Branch>
            ) : docs[0] !== undefined ? (
              <Leaf
                icon={ICON.doc}
                label="Global AGENTS.md"
                route={{ page: "doc", id: docs[0].id }}
                current={here === "doc"}
                {...go}
              />
            ) : catalog.data === undefined ? (
              <Unread read={catalog} what="Could not list your files" />
            ) : null}
            {home ? (
              <>
                <Leaf icon={ICON.rule} label="Rules" route={{ page: "rules" }} {...go} />
                <Leaf icon={ICON.skill} label="Skills" route={{ page: "skills" }} {...go} />
              </>
            ) : (
              <>
                <Branch
                  id="rules"
                  icon={ICON.rule}
                  label="Rules"
                  route={{ page: "rules" }}
                  current={here === "rules" || (route.page === "rule" && route.id === NEW_RULE)}
                  lines
                  holds={route.page === "rule" && route.id !== NEW_RULE}
                >
                  {() =>
                    rules.data === undefined ? (
                      <Unread read={rules} what="Could not list rules" />
                    ) : (
                      rules.data.rules.map(({ id, name }) => (
                        <Leaf
                          key={id}
                          plain
                          label={name || "Untitled rule"}
                          route={{ page: "rule", id }}
                          current={route.page === "rule" && route.id === id}
                        />
                      ))
                    )
                  }
                </Branch>
                <Branch
                  id="skills"
                  icon={ICON.skill}
                  label="Skills"
                  route={{ page: "skills" }}
                  current={here === "skills"}
                  holds={here === "skill"}
                >
                  {() =>
                    catalog.data === undefined ? (
                      <Unread read={catalog} what="Could not list skills" />
                    ) : (
                      <SkillRows catalog={catalog.data} route={route} />
                    )
                  }
                </Branch>
              </>
            )}
          </Section>
          <Section id="projects" label="Projects">
            <Unread read={sources} what="Could not list projects" />
            <Some
              id="projects"
              items={sources.data?.projects ?? []}
              isCurrent={({ id }) => "projectId" in route && route.projectId === id}
            >
              {(project) => {
                const row = {
                  icon: ICON.project,
                  label: project.name,
                  route: { page: "project", projectId: project.id, sourceId: null } as Route,
                };
                const holds = "projectId" in route && route.projectId === project.id;
                return home ? (
                  <Leaf key={project.id} {...row} {...go} />
                ) : (
                  <Branch
                    key={project.id}
                    id={`project:${project.id}`}
                    {...row}
                    current={holds && here === "project"}
                    holds={holds}
                  >
                    {() => <ProjectRows project={project} route={route} />}
                  </Branch>
                );
              }}
            </Some>
          </Section>
          <Section id="plugins" label="Plugins">
            <Unread read={plugins} what="Could not list plugins" />
            <Some
              id="plugins"
              items={plugins.data?.plugins ?? []}
              isCurrent={({ id }) => "pluginId" in route && route.pluginId === id}
            >
              {(plugin) => (
                <Branch
                  key={plugin.id}
                  id={`plugin:${plugin.id}`}
                  icon={ICON.plugin}
                  label={plugin.name}
                  holds={"pluginId" in route && route.pluginId === plugin.id}
                >
                  {() =>
                    pluginEntries(plugin).map(({ icon, label, route: to, skill }) =>
                      skill === undefined ? (
                        <Leaf
                          key={JSON.stringify(to)}
                          icon={icon}
                          label={label}
                          route={to}
                          current={sameRoute(route, to)}
                        />
                      ) : (
                        <SkillBranch
                          key={skill}
                          id={`plugin:${plugin.id}:${skill}`}
                          name={label}
                          root={skill}
                          files={plugin.files
                            .map(({ path }) => path)
                            .filter((path) => path.startsWith(skill))}
                          toFile={(path) => ({ page: "plugin-file", pluginId: plugin.id, path })}
                          open={
                            route.page === "plugin-file" &&
                            route.pluginId === plugin.id &&
                            route.path.startsWith(skill)
                              ? route.path
                              : null
                          }
                        />
                      ),
                    )
                  }
                </Branch>
              )}
            </Some>
          </Section>
          <McpSection mcp={mcp} route={route} />
        </>
      )}
    </nav>
  );
}

export const AddButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <Button type="button" size="sm" className={TOUCH} onClick={onClick}>
    <Icon name="Plus" className="size-3.5" aria-hidden />
    {label}
  </Button>
);
