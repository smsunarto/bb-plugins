import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  useCallback,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { cn } from "../../lib/utils.ts";
import type { CatalogListing } from "../catalog/contract.ts";
import type { DocumentMetadata } from "../documents/model.ts";
import type { McpServer } from "../mcp/contract.ts";
import type { Plugin } from "../prompts/shared/schema.ts";
import type { RulesState } from "../shared/rules.ts";
import { Confirm } from "./confirm.tsx";
import {
  refreshMcp,
  refusalOf,
  useCatalog,
  useCatalogChange,
  useRuleChange,
  useRules,
  useServers,
} from "./data.ts";
import { putDraft } from "./drafts.ts";
import { Hint } from "./hint.tsx";
import { ICON } from "./icons.tsx";
import { NameDialog, NewSkillDialog } from "./dialogs.tsx";
import { attempt } from "./notice.tsx";
import { PageLink, TOUCH, useGo } from "./page.tsx";
import { previewFor } from "./pages/preview.tsx";
import { queryClient } from "./query.ts";
import { NEW_RULE, parentOf, subPathOf, trailOf, type Crumb, type Route } from "./routes.ts";
import { queryKey, useRpcMutation } from "./rpc.ts";
import { isMarkdown, setSourceMode, useSourceMode } from "./text.tsx";

const CATALOG = queryKey("catalog");
const RULES = queryKey("rules");
const SOURCES = queryKey("documentSources");
const PLUGINS = queryKey("plugins");
const SERVERS = queryKey("mcpServers");

/**
 * Data a page already loaded, read from the cache, or null when that read failed. It adds no
 * query observer, so naming a page never fetches.
 */
function useCached<T>(client: QueryClient, key: QueryKey): T | null | undefined {
  const onChange = useCallback(
    (notify: () => void) => client.getQueryCache().subscribe(notify),
    [client],
  );
  return useSyncExternalStore(
    onChange,
    useCallback(() => {
      const state = client.getQueryState<T>(key);
      return state?.data ?? (state?.status === "error" ? null : undefined);
    }, [client, key]),
  );
}

export function useTrail(route: Route): Crumb[] {
  const catalog = useCached<CatalogListing>(queryClient, CATALOG);
  const rules = useCached<RulesState>(queryClient, RULES);
  const sources = useCached<DocumentMetadata>(queryClient, SOURCES);
  const plugins = useCached<{ plugins: Plugin[] }>(queryClient, PLUGINS);
  const servers = useCached<{ servers: McpServer[] }>(queryClient, SERVERS);
  /** A name from its list, by the rule `Names` sets. */
  const nameIn = (list: readonly { id: string; name: string }[] | null | undefined, id: string) =>
    list && (list.find((entry) => entry.id === id)?.name ?? null);
  return trailOf(route, {
    doc: (id) => (catalog?.docs.length === 1 ? null : nameIn(catalog && catalog.docs, id)),
    rule: (id) => nameIn(rules && rules.rules, id),
    project: (id) => nameIn(sources && sources.projects, id),
    plugin: (id) => nameIn(plugins && plugins.plugins, id),
    mcp: (id) => nameIn(servers && servers.servers, id),
  });
}

/** An item's place in the title bar while its name loads. */
const LoadingName = () => (
  <span aria-busy="true" aria-label="Loading">
    <Skeleton className="h-4 w-24" />
  </span>
);

const skillOf = (route: Route): string | undefined =>
  route.page === "skill"
    ? route.name
    : route.page === "project-file" || route.page === "plugin-file"
      ? /(?:^|\/)skills\/([^/]+)\//.exec(route.path)?.[1]
      : undefined;

/** The title bar: where the page is on a wide screen, the way back on a phone. */
export function HeaderTitle({ route }: { route: Route }) {
  const compact = useIsCompactViewport();
  const trail = useTrail(route);
  const last = trail.at(-1)!;
  // The page itself names a rule in its field, and a skill's open file above its text.
  const short = route.page === "rule" ? "Rule" : (skillOf(route) ?? last.label);
  if (compact)
    return route.page === "home" ? (
      <span className="truncate text-base font-semibold">Agent Instructions</span>
    ) : (
      <span data-ai-root className="flex min-w-0 items-center">
        <PageLink
          route={parentOf(trail)}
          label="Back"
          className="-ml-2 flex size-11 shrink-0 items-center justify-center rounded-md"
        >
          <Icon name="ChevronLeft" className="size-5" aria-hidden />
        </PageLink>
        {short === undefined ? (
          <LoadingName />
        ) : (
          <span className="truncate text-base font-semibold" title={short}>
            {short}
          </span>
        )}
      </span>
    );
  return (
    <nav
      aria-label="Where you are"
      data-ai-root
      className="flex min-w-0 items-center gap-2 text-sm"
    >
      <Icon
        name="agent-instructions/plugin"
        className="size-4 shrink-0 text-muted-foreground"
        aria-hidden
      />
      {trail.map((crumb, index) => (
        <Fragment key={`${index}:${crumb.label}`}>
          {index > 0 && (
            <span className="shrink-0 text-muted-foreground" aria-hidden="true">
              /
            </span>
          )}
          {crumb.label === undefined ? (
            <LoadingName />
          ) : crumb === last ? (
            <span
              className="min-w-0 truncate font-semibold"
              title={crumb.label}
              aria-current="page"
            >
              {crumb.label}
            </span>
          ) : crumb.route === undefined ? (
            <span className="shrink-0 truncate text-muted-foreground">{crumb.label}</span>
          ) : (
            <PageLink
              route={crumb.route}
              className="min-w-0 truncate rounded-sm text-muted-foreground hover:text-foreground"
            >
              {crumb.label}
            </PageLink>
          )}
        </Fragment>
      ))}
    </nav>
  );
}

/**
 * An item's on switch. bb Monokai draws every button in a phone's title bar as a 44px circle, so
 * there the switch is drawn inside its button instead of being the button.
 */
function TitleSwitch({
  label,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const compact = useIsCompactViewport();
  if (!compact)
    return (
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    );
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
    >
      <span
        aria-hidden
        className={cn(
          "flex h-4.5 w-8 items-center rounded-full p-0.5",
          checked ? "justify-end bg-foreground" : "bg-input",
        )}
      >
        <span
          className={cn("size-3.5 rounded-full", checked ? "bg-background" : "bg-foreground")}
        />
      </span>
    </button>
  );
}

/** A menu's button in the title bar. */
function MenuButton({
  label,
  icon,
  className,
  onClick,
  ...trigger
}: ComponentProps<typeof Button> & { label: string; icon: string }) {
  const compact = useIsCompactViewport();
  return (
    <Button
      {...trigger}
      type="button"
      variant="ghost"
      size="icon-sm"
      tone="muted"
      className={cn(TOUCH, className)}
      aria-label={label}
      onClick={(event) => {
        // A tap leaves the focus where it was, and a phone's sheet hands it back to what had it.
        if (compact) event.currentTarget.focus();
        onClick?.(event);
      }}
    >
      <Icon name={icon} className="size-4" aria-hidden />
    </Button>
  );
}

/** Everything a phone can add, on its first page. */
function AddMenu() {
  const go = useGo();
  const [skill, setSkill] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <MenuButton label="New" icon="Plus" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <Entry icon={ICON.rule} onSelect={() => go({ page: "rule", id: NEW_RULE })}>
            New rule
          </Entry>
          <Entry icon={ICON.skill} onSelect={() => setSkill(true)}>
            New skill
          </Entry>
          <Entry icon={ICON.mcp} onSelect={() => go({ page: "mcp-add" })}>
            Add MCP server
          </Entry>
        </DropdownMenuContent>
      </DropdownMenu>
      <NewSkillDialog open={skill} onClose={() => setSkill(false)} />
    </>
  );
}

/** The open item's switch and menu. */
export function HeaderActions({ route }: { route: Route }) {
  const compact = useIsCompactViewport();
  switch (route.page) {
    case "home":
      return compact ? <AddMenu /> : null;
    case "doc":
      return <DocActions id={route.id} />;
    case "rule":
      return <RuleActions id={route.id} />;
    case "skill":
      return <SkillActions key={route.name} name={route.name} path={route.path} />;
    case "mcp":
      return <ServerActions id={route.id} />;
    case "project-file":
    case "plugin-file":
      return isMarkdown(route.path) ? <More /> : null;
    case "tool":
      return <More />;
    default:
      return null;
  }
}

function More({ children, markdown = true }: { children?: ReactNode; markdown?: boolean }) {
  const source = useSourceMode();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <MenuButton label="More" icon="MoreHorizontal" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {markdown && (
          <DropdownMenuItem onSelect={() => setSourceMode(!source)}>
            <Icon name={source ? "FileText" : "Code"} aria-hidden />
            {source ? "Edit as text" : "Edit as Markdown"}
          </DropdownMenuItem>
        )}
        {children !== undefined && (
          <>
            {markdown && <DropdownMenuSeparator />}
            {children}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const Entry = ({
  icon,
  children,
  danger = false,
  onSelect,
}: {
  icon: string;
  children: string;
  danger?: boolean;
  onSelect: () => void;
}) => (
  <DropdownMenuItem onSelect={onSelect} className={cn(danger && "text-destructive-text")}>
    <Icon name={icon} aria-hidden />
    {children}
  </DropdownMenuItem>
);

function RuleActions({ id }: { id: string }) {
  const rules = useRules().data;
  const change = useRuleChange();
  const go = useGo();
  const page = subPathOf({ page: "rule", id });
  const rule = rules?.rules.find((entry) => entry.id === id);
  if (rule === undefined) return id === NEW_RULE ? <More /> : null;
  const locked = rules?.readOnly === true || change.isPending;
  return (
    <>
      <Hint label="Preview">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          tone="muted"
          aria-label="Preview"
          className={TOUCH}
          onClick={() => {
            previewFor(rule.when);
            go({ page: "preview" });
          }}
        >
          <Icon name="Eye" className="size-4" aria-hidden />
        </Button>
      </Hint>
      <TitleSwitch
        label={`${rule.name || "Untitled rule"} on`}
        checked={rule.enabled}
        disabled={locked}
        onCheckedChange={(enabled) =>
          attempt(
            page,
            change.mutateAsync({ op: "save", previous: rule, rule: { ...rule, enabled } }),
            refusalOf,
          )
        }
      />
      <More>
        <Entry
          icon="Trash2"
          danger
          onSelect={() => {
            if (locked) return;
            attempt(page, change.mutateAsync({ op: "delete", previous: rule }), refusalOf, () => {
              // The rule is in Recently deleted; text typed over it goes with the page.
              putDraft(page, undefined);
              go({ page: "rules" }, { replace: true });
            });
          }}
        >
          Delete
        </Entry>
      </More>
    </>
  );
}

function DocActions({ id }: { id: string }) {
  const catalog = useCatalog().data;
  const change = useCatalogChange();
  const go = useGo();
  const [asking, setAsking] = useState<"rename" | "new" | null>(null);
  const page = subPathOf({ page: "doc", id });
  const doc = catalog?.docs.find((entry) => entry.id === id);
  if (catalog === undefined || doc === undefined) return null;
  const locked = catalog.readOnly === true || change.isPending;
  const several = catalog.docs.length > 1;
  return (
    <>
      <TitleSwitch
        label={`${several ? doc.name : "Global AGENTS.md"} on`}
        checked={doc.enabled}
        disabled={locked}
        onCheckedChange={(enabled) =>
          attempt(page, change.mutateAsync({ op: "setDocEnabled", id, enabled }), refusalOf)
        }
      />
      <More>
        <Entry icon="Plus" onSelect={() => setAsking("new")}>
          New global file
        </Entry>
        {several && (
          <Entry icon="Edit" onSelect={() => setAsking("rename")}>
            Rename
          </Entry>
        )}
        {several && (
          <Entry
            icon="Trash2"
            danger
            onSelect={() => {
              if (locked) return;
              attempt(
                page,
                change.mutateAsync({ op: "deleteDoc", id, expectedSha256: doc.sha256 }),
                refusalOf,
                () => {
                  putDraft(page, undefined);
                  go({ page: "preview" }, { replace: true });
                },
              );
            }}
          >
            Delete
          </Entry>
        )}
      </More>
      <NameDialog
        open={asking === "new"}
        title="New global file"
        label="Name"
        action="Create"
        onClose={() => setAsking(null)}
        change={(name) => ({ op: "createDoc", name })}
        then={(_, created) => (created === undefined ? null : { page: "doc", id: created })}
      />
      <NameDialog
        open={asking === "rename"}
        title={`Rename ${doc.name}`}
        label="Name"
        action="Rename"
        icon="Edit"
        initial={doc.name}
        onClose={() => setAsking(null)}
        change={(name) => ({ op: "renameDoc", id, name })}
      />
    </>
  );
}

function SkillActions({ name, path }: { name: string; path: string }) {
  const catalog = useCatalog().data;
  const change = useCatalogChange();
  const go = useGo();
  const [adding, setAdding] = useState(false);
  const page = subPathOf({ page: "skill", name, path });
  const skill = catalog?.skills.find((entry) => entry.name === name);
  const file = useCached<{ sha256: string | null }>(
    queryClient,
    queryKey("catalogFile", { skill: name, path }),
  );
  if (catalog === undefined || skill === undefined) return null;
  const locked = catalog.readOnly === true || change.isPending;
  const remove = (whole: boolean) => {
    if (locked) return;
    const sha = file?.sha256;
    if (!whole && !sha) return;
    attempt(
      page,
      change.mutateAsync(
        whole
          ? { op: "deleteSkill", name, expectedTreeSha: skill.treeSha }
          : { op: "deleteFile", skill: name, path, expectedSha256: sha! },
      ),
      refusalOf,
      () => {
        putDraft(page, undefined);
        go(whole ? { page: "skills" } : { page: "skill", name, path: "SKILL.md" }, {
          replace: true,
        });
      },
    );
  };
  return (
    <>
      <TitleSwitch
        label={`${name} on`}
        checked={skill.enabled}
        disabled={locked}
        onCheckedChange={(enabled) =>
          attempt(page, change.mutateAsync({ op: "setSkillEnabled", name, enabled }), refusalOf)
        }
      />
      <More markdown={isMarkdown(path)}>
        <Entry icon="Plus" onSelect={() => setAdding(true)}>
          New file
        </Entry>
        {path !== "SKILL.md" && (
          <Entry icon="Trash2" danger onSelect={() => remove(false)}>
            Delete this file
          </Entry>
        )}
        <Entry icon="Trash2" danger onSelect={() => remove(true)}>
          Delete skill
        </Entry>
      </More>
      <NameDialog
        open={adding}
        title={`New file in ${name}`}
        label="Path, such as references/tone.md"
        action="Create"
        onClose={() => setAdding(false)}
        change={(typed) => ({
          op: "saveFile",
          skill: name,
          path: typed,
          content: "",
          expectedSha256: null,
        })}
        then={(typed) => ({ page: "skill", name, path: typed })}
      />
    </>
  );
}

function ServerActions({ id }: { id: string }) {
  const client = useQueryClient();
  const go = useGo();
  const page = subPathOf({ page: "mcp", id });
  const server = useServers().data?.servers.find((entry) => entry.id === id);
  const [asking, setAsking] = useState(false);
  const onSettled = () => refreshMcp(client);
  const setEnabled = useRpcMutation("mcpSetEnabled", { onSettled });
  const remove = useRpcMutation("mcpRemove", { onSettled });
  if (server === undefined) return null;
  return (
    <>
      <TitleSwitch
        label={`${server.name} on`}
        checked={server.enabled}
        disabled={setEnabled.isPending}
        onCheckedChange={(enabled) =>
          attempt(page, setEnabled.mutateAsync({ connection: id, enabled }), () => null)
        }
      />
      <More markdown={false}>
        <Entry icon="Trash2" danger onSelect={() => setAsking(true)}>
          Remove from bb
        </Entry>
      </More>
      <Confirm
        open={asking}
        title="Remove this server?"
        body={`This removes ${server.name} from bb. No agent can use its tools until you add it again. bb forgets its sign-in too.`}
        no={{ icon: "X", label: "Cancel" }}
        yes={{ icon: "Trash2", label: "Remove" }}
        onAnswer={(yes) => {
          setAsking(false);
          if (yes)
            attempt(
              page,
              remove.mutateAsync({ connection: id }),
              () => null,
              () => go({ page: "preview" }, { replace: true }),
            );
        }}
      />
    </>
  );
}
