import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { cn } from "@bb-plugins/ui/utils";
import type { DocumentSource } from "../../contract/documents.ts";
import { AgentStack, IconChip, machineIcon, Universal } from "../chips.tsx";
import { messageOf, useSources, useTargets } from "../data.ts";
import { EditorFrame, useEditing, type SaveOutcome, type Stored } from "../editing.tsx";
import { ICON } from "../icons.tsx";
import { linkedPath } from "../links.ts";
import { NewSkillDialog } from "../dialogs.tsx";
import {
  Act,
  AddButton,
  Banner,
  Column,
  Failed,
  Heading,
  ItemSkeleton,
  Missing,
  Nothing,
  PageLink,
  Pick,
  SCROLL,
  Search,
  Toolbar,
  useGo,
} from "../page.tsx";
import { checkoutOf, documentSource, subPathOf, type Checkout, type Route } from "../routes.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";
import { SkillFiles } from "../skill-files.tsx";
import { SkillText } from "./catalog.tsx";

const SKILL_FILE = /^(.*\/skills\/([^/]+))\/SKILL\.md$/;
/** Files another window or an agent can change have no event, so an open page looks again. */
const LOOK_AGAIN_MS = 15_000;

/** `~/git/shop` for a folder in someone's home. */
export const shortPath = (path: string): string =>
  path.replace(/^(?:\/home|\/Users)\/[^/]+(?=\/|$)/, "~");

const readableBy = (claudeOwnFile: boolean, providers: readonly { id: string; name: string }[]) =>
  claudeOwnFile ? providers.filter(({ id }) => id !== "claude-code") : [];

export function ProjectPage({
  projectId,
  sourceId,
}: {
  projectId: string;
  sourceId: string | null;
}) {
  const sources = useSources();
  const targets = useTargets().data;
  const go = useGo();
  const project = sources.data?.projects.find(({ id }) => id === projectId);
  const checkout = checkoutOf(project, sourceId);
  if (project === undefined || checkout === undefined)
    return (
      <Missing list={sources} loading={<ProjectSkeleton />}>
        {project === undefined
          ? "This project is no longer in bb."
          : "This project has no checkout yet."}
      </Missing>
    );
  return (
    <Checkouts
      key={checkout.id}
      project={project}
      checkout={checkout}
      source={documentSource(projectId, checkout)}
      providers={targets?.providers ?? []}
      picker={
        <Pick
          label="Checkout"
          value={checkout.id}
          onChange={(next) => go({ page: "project", projectId, sourceId: next })}
          options={project.sources.map((entry) => ({
            value: entry.id,
            label: entry.hostName,
            note: entry.connected ? shortPath(entry.rootPath) : "Offline",
            icon: (
              <Icon
                name={machineIcon(targets?.hosts.find(({ id }) => id === entry.hostId))}
                className="size-3.5"
                aria-hidden
              />
            ),
          }))}
          className="max-w-96 max-md:w-full"
        />
      }
    />
  );
}

function Checkouts({
  project,
  checkout,
  source,
  providers,
  picker,
}: {
  project: { id: string; name: string };
  checkout: Checkout;
  source: DocumentSource;
  providers: readonly { id: string; name: string }[];
  picker: React.ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const files = useRpcQuery("documentFiles", source, { enabled: checkout.connected });
  const missing = new Set(files.data?.missing);
  const wanted = query.trim().toLowerCase();
  const listed = (files.data?.files ?? []).filter((path) => path.toLowerCase().includes(wanted));
  const always = ["AGENTS.md", "CLAUDE.md", ".bb/AGENTS.md"].filter((path) =>
    listed.includes(path),
  );
  const skills = listed.filter((path) => SKILL_FILE.test(path));
  const toFile = (path: string): Route => ({
    page: "project-file",
    projectId: project.id,
    sourceId: checkout.id,
    path,
  });
  const claude = files.data !== undefined && !missing.has("CLAUDE.md");
  return (
    <>
      <Toolbar>
        {picker}
        <Search label="Search file names" value={query} onChange={setQuery} />
        <AddButton label="New" onClick={() => setAdding(true)} />
      </Toolbar>
      <NewSkillDialog open={adding} onClose={() => setAdding(false)} source={source} />
      {!checkout.connected ? (
        <div className="px-5 max-md:px-4">
          <Banner tone="plain" icon="Folder">
            <p>{checkout.hostName} is offline. These files open when it is back.</p>
          </Banner>
        </div>
      ) : (
        <>
          {claude && <MergeBanner source={source} />}
          {files.data === undefined ? (
            files.isError ? (
              <div className="px-5 max-md:px-4">
                <Failed error={files.error.message} retry={() => void files.refetch()} />
              </div>
            ) : (
              <FileSkeletons />
            )
          ) : (
            <div className="@container flex min-h-0 flex-1 flex-col">
              <FileHead />
              <div className={cn("min-h-0 flex-1 pb-16", SCROLL)}>
                {files.data.warnings.map((warning) => (
                  <div key={warning} className="px-5 pt-3 max-md:px-4">
                    <Banner tone="warning">
                      <p className="min-w-0 break-words">{warning}</p>
                    </Banner>
                  </div>
                ))}
                {always.length > 0 && <GroupTitle>Read every time</GroupTitle>}
                <ul>
                  {always.map((path) => (
                    <FileRow
                      key={path}
                      icon={ICON.doc}
                      name={path}
                      says={missing.has(path) ? "Not in this checkout" : "Top folder"}
                      route={toFile(path)}
                      absent={missing.has(path)}
                      readBy={
                        path === "CLAUDE.md" ? (
                          <AgentStack agents={[{ id: "claude-code", name: "Claude Code" }]} />
                        ) : path === "AGENTS.md" && claude ? (
                          <AgentStack agents={readableBy(true, providers)} />
                        ) : (
                          <Universal />
                        )
                      }
                    />
                  ))}
                </ul>
                {skills.length > 0 && <GroupTitle>Skills</GroupTitle>}
                <ul>
                  {skills.map((path) => (
                    <FileRow
                      key={path}
                      icon={ICON.skill}
                      name={SKILL_FILE.exec(path)![2]!}
                      says={path}
                      mono
                      route={toFile(path)}
                    />
                  ))}
                </ul>
                {always.length + skills.length === 0 && !files.data.truncated && (
                  <Nothing>No file matches.</Nothing>
                )}
                {files.data.truncated && (
                  <Nothing>This checkout has more files than fit here. Search for one.</Nothing>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}

const NAME = "@2xl:w-55 @2xl:shrink-0";

const FileHead = () => (
  <div className="flex h-8 shrink-0 items-center gap-3 border-b border-border px-5 text-xs text-muted-foreground @max-2xl:hidden">
    <span className="w-3.5 shrink-0" />
    <span className={NAME}>Name</span>
    <span className="min-w-0 flex-1">File</span>
    <span className="w-72 shrink-0">Read by</span>
  </div>
);
const FILE =
  "flex min-h-10 min-w-0 items-center gap-3 border-b border-border px-5 max-md:min-h-14 max-md:px-4";

/** A checkout's files while they load: the first title, then rows. */
const FileSkeletons = () => (
  <div className="@container flex min-h-0 flex-1 flex-col" aria-busy="true" aria-label="Loading">
    <FileHead />
    <div className="flex h-10 shrink-0 items-end px-5 pb-1.5 max-md:px-4">
      <Skeleton className="h-3.5 w-28" />
    </div>
    <ul>
      {["w-20", "w-24", "w-32", "w-40", "w-28", "w-36"].map((width) => (
        <li key={width} className={FILE}>
          <Skeleton className="size-3.5 shrink-0" />
          <span className={NAME}>
            <Skeleton className={cn("h-3.5", width)} />
          </span>
        </li>
      ))}
    </ul>
  </div>
);

const ProjectSkeleton = () => (
  <>
    <Toolbar>
      <Skeleton className="h-8 w-64 max-md:w-full" />
      <Skeleton className="h-8 min-w-40 flex-1" />
      <Skeleton className="h-8 w-18 max-md:h-11" />
    </Toolbar>
    <FileSkeletons />
  </>
);

export const GroupTitle = ({ children }: { children: string }) => (
  <h2 className="flex h-10 items-end truncate px-5 pb-1.5 font-semibold max-md:px-4">{children}</h2>
);

function FileRow({
  icon,
  name,
  says,
  route,
  readBy,
  mono = false,
  absent = false,
}: {
  icon: string;
  name: string;
  says: string;
  route: Route;
  readBy?: React.ReactNode;
  mono?: boolean;
  /** Not created yet; opening it starts it. */
  absent?: boolean;
}) {
  return (
    <li className={cn("relative hover:bg-state-hover", FILE)}>
      <PageLink
        route={route}
        label={absent ? `Create ${name}` : name}
        className="absolute inset-0"
      />
      <Icon name={icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col @2xl:flex-row @2xl:gap-3",
          absent && "text-muted-foreground",
        )}
      >
        <span className={cn("truncate font-medium", NAME)} title={name}>
          {name}
        </span>
        <span
          className={cn(
            "min-w-0 truncate text-muted-foreground @2xl:flex-1",
            mono && "font-mono text-xs @2xl:leading-5",
          )}
          title={says}
        >
          {says}
        </span>
      </div>
      <span className="flex shrink-0 items-center justify-between gap-3 @2xl:w-72">
        <span className={cn(absent && "opacity-50")}>{readBy}</span>
        {absent && (
          <span
            aria-hidden="true"
            className="flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 font-medium text-foreground"
          >
            <Icon name="Plus" className="size-3.5" aria-hidden />
            Create
          </span>
        )}
      </span>
    </li>
  );
}

/** Offers to merge CLAUDE.md into AGENTS.md, and follows the agent that does it. */
function MergeBanner({ source }: { source: DocumentSource }) {
  const client = useQueryClient();
  const navigate = useBbNavigate();
  const state = useRpcQuery("mergeState", source, {
    refetchInterval: ({ state: { data } }) => (data?.thread?.state === "running" ? 5_000 : false),
  });
  const start = useRpcMutation("startMerge", {
    onSettled: () => client.invalidateQueries({ queryKey: queryKey("mergeState", source) }),
  });
  const { lines = 0, thread = null } = state.data ?? {};
  const running = thread?.state === "running";
  if (lines === 0 && !running) return null;
  const open = thread !== null && (
    <Act icon="ExternalLink" onClick={() => navigate.toThread(thread.id)}>
      Open thread
    </Act>
  );
  return (
    <div className="px-5 pb-3 max-md:px-4">
      <Banner
        tone={start.isError ? "error" : "info"}
        icon={ICON.merge}
        actions={
          running ? (
            open
          ) : (
            <>
              {open}
              <Act
                icon={ICON.merge}
                variant="default"
                disabled={start.isPending}
                onClick={() => start.mutate(source)}
              >
                Merge with an agent
              </Act>
            </>
          )
        }
      >
        <p>
          {start.isError
            ? messageOf(start.error)
            : running
              ? "An agent is merging CLAUDE.md into AGENTS.md."
              : `CLAUDE.md has ${lines} ${lines === 1 ? "line" : "lines"} that AGENTS.md doesn't. Only Claude Code reads ${lines === 1 ? "it" : "them"}.`}
        </p>
      </Banner>
    </div>
  );
}

export function ProjectFilePage({
  projectId,
  sourceId,
  path,
}: {
  projectId: string;
  sourceId: string;
  path: string;
}) {
  const sources = useSources();
  const project = sources.data?.projects.find(({ id }) => id === projectId);
  const checkout = project?.sources.find(({ id }) => id === sourceId);
  if (project === undefined || checkout === undefined)
    return <Missing list={sources}>This checkout is no longer in bb.</Missing>;
  return (
    <FileEditor
      key={`${sourceId}/${path}`}
      name={project.name}
      source={documentSource(projectId, checkout)}
      path={path}
      connected={checkout.connected}
      hostName={checkout.hostName}
    />
  );
}

function FileEditor({
  name,
  source,
  path,
  connected,
  hostName,
}: {
  name: string;
  source: DocumentSource;
  path: string;
  connected: boolean;
  hostName: string;
}) {
  const client = useQueryClient();
  const toFile = (next: string): Route => ({
    page: "project-file",
    projectId: source.projectId,
    sourceId: source.sourceId,
    path: next,
  });
  const page = subPathOf(toFile(path));
  const target = { ...source, path };
  const file = useRpcQuery("readDocument", target, {
    enabled: connected,
    refetchInterval: LOOK_AGAIN_MS,
  });
  const files = useRpcQuery("documentFiles", source, { enabled: connected, staleTime: 30_000 });
  const saveFile = useRpcMutation("saveDocument");
  const { data } = file;
  const stored = useMemo<Stored<string> | undefined>(
    () => (data === undefined ? undefined : { value: data.content, exists: data.sha256 !== null }),
    [data],
  );
  const save = async (content: string): Promise<SaveOutcome<string>> => {
    const result = await saveFile.mutateAsync({
      ...target,
      content,
      expectedSha256: data?.sha256 ?? null,
    });
    if (result.outcome === "conflict") {
      await file.refetch();
      return { outcome: "conflict" };
    }
    client.setQueryData(queryKey("readDocument", target), {
      content,
      sha256: result.sha256,
      readOnly: null,
    });
    void client.invalidateQueries({ queryKey: queryKey("documentFiles", source) });
    void client.invalidateQueries({ queryKey: queryKey("mergeState", source) });
    return { outcome: "saved" };
  };
  const skill = /^(.*\/skills\/([^/]+))\//.exec(path);
  const title = SKILL_FILE.exec(path)?.[2] ?? path;
  const editing = useEditing({
    page,
    label: title,
    stored,
    same: (a: string, b: string) => a === b,
    save,
  });
  const { value } = editing;
  if (!connected && value === undefined)
    return (
      <Column>
        <Banner tone="plain" icon="Folder">
          <p>{hostName} is offline. This file opens when it is back.</p>
        </Banner>
      </Column>
    );
  if (value === undefined)
    return file.isError ? (
      <Column>
        <Failed error={file.error.message} retry={() => void file.refetch()} />
      </Column>
    ) : (
      <ItemSkeleton />
    );
  const readOnly = data?.readOnly ?? null;
  const inSkill =
    skill === null
      ? []
      : (files.data?.files ?? []).filter((entry) => entry.startsWith(`${skill[1]}/`));
  return (
    <>
      <SkillFiles files={inSkill} current={path} route={toFile} />
      <EditorFrame
        editing={editing}
        path={path}
        text={String}
        notice={
          readOnly !== null && (
            <Banner tone="plain" icon="Lock">
              <p className="min-w-0 break-words">{readOnly}</p>
            </Banner>
          )
        }
      >
        <Heading title={title}>
          <IconChip name={ICON.project}>{name}</IconChip>
        </Heading>
        <SkillText
          page={page}
          path={path}
          value={value}
          onChange={editing.set}
          onSave={editing.save}
          linkTo={async (href) => {
            const to = linkedPath(path, href);
            if (to === null) return null;
            // The text can be here before the list, which also names files the checkout lacks.
            const list = files.data ?? (await files.refetch()).data;
            return list?.files.includes(to) && !list.missing.includes(to) ? toFile(to) : null;
          }}
          readOnly={readOnly !== null}
        />
      </EditorFrame>
    </>
  );
}
