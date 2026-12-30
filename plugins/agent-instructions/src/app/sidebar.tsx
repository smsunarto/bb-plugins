import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import {
  SidebarAction,
  SidebarBranch,
  SidebarFailed,
  SidebarItem,
  SidebarList,
  SidebarLoading,
  SidebarNote,
  SidebarRows,
  SidebarSection,
} from "@bb-plugins/ui/sidebar-list";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import type { CatalogListing } from "../catalog/contract.ts";
import type { DocumentMetadata } from "../documents/model.ts";
import type { Plugin } from "../prompts/shared/schema.ts";
import { useIssues } from "./attention.ts";
import { useCatalog, useMcp, usePlugins, useRules, useSources, type McpState } from "./data.ts";
import { Hint } from "./hint.tsx";
import { ICON } from "./icons.tsx";
import { PageLink, RouteLink, Search, TOUCH } from "./page.tsx";
import { checkoutOf, documentSource, NEW_RULE, noteTool, type Route } from "./routes.ts";
import { useRpcQuery } from "./rpc.ts";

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

interface RowProps {
  icon?: string;
  tone?: string;
  label: string;
  current?: boolean;
  end?: ReactNode;
}

const rowOf = ({ icon, tone, label, current = false, end }: RowProps) => ({
  label,
  selected: current,
  end,
  ...(icon === undefined
    ? {}
    : {
        icon: <Icon name={icon} aria-hidden {...(tone === undefined ? {} : { className: tone })} />,
      }),
});

/** `note` joins the name for someone who can't see the mark at the row's end. */
const Leaf = ({ route, note, ...row }: RowProps & { route: Route; note?: string | undefined }) => (
  <SidebarItem
    {...rowOf(row)}
    target={
      <RouteLink
        route={route}
        {...(note === undefined ? {} : { "aria-label": `${row.label}, ${note}` })}
      />
    }
  />
);

/** A row that opens to show what it holds, and is open when the open page is inside (`holds`). */
function Branch({
  id,
  holds,
  route,
  children,
  ...row
}: RowProps & { id: string; holds: boolean; route?: Route; children: () => ReactNode }) {
  const open = useOpened(id, holds);
  return (
    <SidebarBranch
      {...rowOf(row)}
      {...(route === undefined ? {} : { target: <RouteLink route={route} /> })}
      open={open}
      onToggle={() => setOpened(id, !open)}
    >
      {children}
    </SidebarBranch>
  );
}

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
    <SidebarSection
      label={label}
      open={open}
      onToggle={() => setOpened(`section:${id}`, !open)}
      actions={actions}
      level={1}
    >
      {children}
    </SidebarSection>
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
        <SidebarItem
          quiet
          label={rest > 0 ? `${rest} more` : "Show fewer"}
          // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the row names it.
          target={<button type="button" onClick={() => setOpened(`all:${id}`, !all)} />}
        />
      )}
    </>
  );
}

/** A list that is on its way, or that could not be read, with Retry. Nothing once it is there. */
function Unread({
  read,
  what,
}: {
  read: { data: unknown; isError: boolean; isFetching: boolean; refetch: () => unknown };
  what: string;
}) {
  if (!read.isError || read.isFetching) return read.data === undefined ? <SidebarLoading /> : null;
  return <SidebarFailed onRetry={() => void read.refetch()}>{what}</SidebarFailed>;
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
      const group = inside.get(name);
      if (group) group.push(path);
      else inside.set(name, [path]);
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
          <Leaf key={path} label={name} route={route(path)} current={path === current} />
        )}
      </Some>
      {folder.folders.map(({ name, path, inside }) => (
        <Branch
          key={path}
          id={`${id}/${path}`}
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
    <Branch id={id} {...row} holds={open !== null}>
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

/** Keep documents first, then skills in listing order. Walk each path's
 * ancestors once so a nested skill also appears inside its parent. */
export function projectFiles(files: readonly string[], missing: readonly string[]) {
  const absent = new Set(missing);
  const listed = files.filter((path) => !absent.has(path));
  const rows = listed.filter((path) => !path.includes("/skills/"));
  const skills = new Map<string, string[]>();
  for (const path of listed) {
    const root = SKILL_FILE.exec(path)?.[1];
    if (root) {
      skills.set(root, []);
      rows.push(path);
    }
  }
  for (const path of listed) {
    for (let i = path.indexOf("/skills/"); i >= 0; i = path.indexOf("/", i + 1)) {
      skills.get(path.slice(0, i + 1))?.push(path);
    }
  }
  return { rows, skills };
}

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
  const listing = useMemo(
    () => files.data && projectFiles(files.data.files, files.data.missing),
    [files.data],
  );
  if (checkout === undefined) return <SidebarNote>No checkout</SidebarNote>;
  if (!checkout.connected) return <SidebarNote>{`${checkout.hostName} is offline`}</SidebarNote>;
  if (!listing) return <Unread read={files} what="Could not read it" />;
  const open = route.page === "project-file" ? route.path : null;
  const { rows, skills } = listing;
  const toFile = (path: string): Route => ({
    page: "project-file",
    projectId: project.id,
    sourceId: checkout.id,
    path,
  });
  /** The row that holds a path: a skill's row stands for its whole folder. */
  const holds = (path: string) =>
    open !== null && (path === open || open.startsWith(SKILL_FILE.exec(path)?.[1] ?? "\0"));
  if (rows.length === 0) return <SidebarNote>No files yet</SidebarNote>;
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
              files={skills.get(root)!}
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

const Mark = ({ icon, tone, label }: { icon: string; tone: string; label: string }) => (
  <Hint label={label}>
    <span
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- it holds an icon.
      role="img"
      aria-label={label}
      className="pointer-events-auto flex size-5 items-center justify-center"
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

/** Why a server does not work, in the words of its page. */
const TROUBLE: Partial<Record<string, string>> = {
  "sign-in": "Signed out",
  approval: "Needs approval",
  unreachable: "Does not answer",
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
              <SidebarAction label="Add server">
                <RouteLink
                  route={{ page: "mcp-add" }}
                  aria-current={route.page === "mcp-add" ? "page" : undefined}
                >
                  <Icon name="Plus" aria-hidden />
                </RouteLink>
              </SidebarAction>
            </Hint>
          </>
        )
      }
    >
      {mcp.loading && <SidebarLoading />}
      {mcp.unavailable !== null &&
        (mcp.retry === null ? (
          <SidebarNote>{mcp.unavailable}</SidebarNote>
        ) : (
          <Unread
            read={{ data: undefined, isError: true, isFetching: false, refetch: mcp.retry }}
            what="Could not list servers"
          />
        ))}
      {mcp.servers.map((server) => {
        const trouble = server.enabled
          ? TROUBLE[mcp.health.get(server.id)?.state ?? ""]
          : undefined;
        const copies = mcp.copies.get(server.slug)?.length ?? 0;
        // A server that does not work matters more than a spare copy.
        const mark =
          trouble !== undefined ? (
            <Mark icon="AlertTriangle" tone="text-warning" label={trouble} />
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
            note={trouble}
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
    <SidebarList
      aria-label="Agent instructions"
      data-ai-root
      within={home ? "page" : "sidebar"}
      className={cn(home && "px-2 pb-6")}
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
        <SidebarRows level={0}>
          {found.map(({ icon, label, route: to }) => (
            <Leaf key={JSON.stringify(to)} icon={icon} label={label} route={to} {...go} />
          ))}
          {found.length === 0 &&
            (mcp.loading ||
            [catalog, rules, sources, plugins].some(({ isPending }) => isPending) ? (
              <SidebarLoading />
            ) : (
              <SidebarNote>Nothing matches</SidebarNote>
            ))}
        </SidebarRows>
      ) : (
        <>
          <SidebarRows level={0}>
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
          </SidebarRows>
          <Section id="yours" label="Yours">
            {docs.length > 1 ? (
              <Branch id="docs" icon={ICON.doc} label="Global AGENTS.md" holds={here === "doc"}>
                {() =>
                  docs.map(({ id, name }) => (
                    <Leaf
                      key={id}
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
                  holds={route.page === "rule" && route.id !== NEW_RULE}
                >
                  {() =>
                    rules.data === undefined ? (
                      <Unread read={rules} what="Could not list rules" />
                    ) : (
                      rules.data.rules.map(({ id, name }) => (
                        <Leaf
                          key={id}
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
    </SidebarList>
  );
}
