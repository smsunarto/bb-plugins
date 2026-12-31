import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { cn } from "@bb-plugins/ui/utils";
import type { DocumentSource } from "../../contract/documents.ts";
import type { DuplicateLine, DuplicateSkill, LineHome } from "../../contract/duplicates.ts";
import type { LocalServer, McpHealth, McpServer } from "../../contract/mcp.ts";
import { IconChip } from "../chips.tsx";
import { Confirm } from "../confirm.tsx";
import {
  messageOf,
  refusalOf,
  retryFailed,
  useCatalog,
  useCatalogChange,
  useFreshScan,
  useMcp,
  useSources,
  useTargetNames,
} from "../data.ts";
import { Hint } from "../hint.tsx";
import { ICON } from "../icons.tsx";
import { Act, Failed, Nothing, RowSkeletons, SCROLL, TextSkeleton, TOUCH } from "../page.tsx";
import { documentSource } from "../routes.ts";
import { queryKey, useAgentInstructionsRpc, useRpcMutation, useRpcQuery } from "../rpc.ts";
import { Places, SignInButton, useRemoveCopies } from "./mcp.tsx";

const DiffCard = lazy(() => import("../diff-card.tsx"));

interface Checkout {
  source: DocumentSource;
  /** The project's name, with its machine when it has more than one checkout. */
  name: string;
}

export function DuplicatesPage() {
  const client = useQueryClient();
  const rpc = useAgentInstructionsRpc();
  const mcp = useMcp();
  useFreshScan();
  const targets = useTargetNames();
  const sources = useSources();
  const lines = useRpcQuery("duplicateLines", null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Asked | null>(null);
  const copies = useRemoveCopies();
  const removeLine = useRpcMutation("removeLine");
  const removeSkill = useRpcMutation("removeProjectSkill");
  const change = useCatalogChange();
  const catalog = useCatalog().data;

  const checkouts: Checkout[] = (sources.data?.projects ?? []).flatMap((project) => {
    const online = project.sources.filter(({ connected }) => connected);
    return online.map((checkout) => ({
      source: documentSource(project.id, checkout),
      name: online.length > 1 ? `${project.name} on ${checkout.hostName}` : project.name,
    }));
  });
  // Each checkout is its own read, so its rows appear as soon as it answers.
  const found = useQueries({
    queries: checkouts.map(({ source }) => ({
      queryKey: queryKey("projectDuplicates", source),
      queryFn: () => rpc.call("projectDuplicates", source),
      staleTime: 60_000,
      retry: false,
    })),
  });
  const reads = [lines, sources, ...found];
  const searching = mcp.scan.pending || reads.some(({ isPending }) => isPending);
  // What is being read again is not a failure any more.
  const failures = [
    ...reads.map((read) => (read.isError && !read.isFetching ? read.error.message : null)),
    mcp.retry === null ? null : mcp.unavailable,
    mcp.scan.error,
  ].filter((entry) => entry !== null);
  const retry = () => {
    mcp.retry?.();
    mcp.scan.retry();
    void retryFailed(client, ["duplicateLines", "documentSources", "projectDuplicates"]);
  };
  const names = new Map(checkouts.map(({ source, name }) => [source.sourceId, name]));

  const refresh = () =>
    Promise.all(
      (
        ["duplicateLines", "projectDuplicates", "rules", "readDocument", "documentFiles"] as const
      ).map((method) => client.invalidateQueries({ queryKey: [method] })),
    );
  const run = async (work: () => Promise<string | null>) => {
    setError(null);
    try {
      setError(await work());
    } catch (thrown) {
      setError(messageOf(thrown));
    } finally {
      await refresh();
    }
  };
  const dropLine = ({ text }: DuplicateLine, from: LineHome) =>
    run(async () => {
      const { outcome } = await removeLine.mutateAsync({ text, from });
      return outcome === "conflict" ? "That text just changed. Look at it again." : null;
    });
  const dropMine = (name: string) =>
    run(async () => {
      const mine = catalog?.skills.find((skill) => skill.name === name);
      if (mine === undefined) return null;
      return refusalOf(
        await change.mutateAsync({ op: "deleteSkill", name, expectedTreeSha: mine.treeSha }),
      );
    });

  const servers = mcp.servers
    .map((server) => ({ server, places: mcp.copies.get(server.slug) ?? [] }))
    .filter(({ places }) => places.length > 0);
  const removable = servers.filter(({ server }) => mcp.health.get(server.id)?.state === "ok");
  const removableCopies = removable.reduce((sum, { places }) => sum + places.length, 0);
  const skills = found.flatMap(({ data }) => data?.skills ?? []);
  const repeated = [
    ...(lines.data?.lines ?? []),
    ...found.flatMap(({ data }) => data?.lines ?? []),
  ];
  const nothing = servers.length + skills.length + repeated.length === 0;
  const homeChip = (home: LineHome, name: string) => (
    <IconChip
      name={home.kind === "doc" ? ICON.doc : home.kind === "rule" ? ICON.rule : ICON.project}
    >
      {home.kind === "file" ? `${names.get(home.source.sourceId) ?? "Project"} / ${name}` : name}
    </IconChip>
  );
  const removeAll = async () => {
    for (const { server, places } of removable) await copies.run(server.id, places);
  };

  return (
    <>
      <div className="@container flex min-h-0 flex-1 flex-col">
        <div className={cn("min-h-0 flex-1 pb-20", SCROLL)}>
          <div className="sticky top-0 z-10 flex h-8 items-center gap-3 border-b border-border bg-background px-5 text-xs text-muted-foreground @max-5xl:hidden">
            <span className="w-3.5 shrink-0" />
            <span className="min-w-0 flex-1">Name</span>
            <span className={KEEP}>Keep</span>
            <span className={COPY}>Copy</span>
            <span className={END} />
          </div>
          {[error, copies.error].map(
            (message) =>
              message !== null && (
                <div key={message} className="px-5 pt-3 @max-5xl:px-4">
                  <Failed error={message} />
                </div>
              ),
          )}
          {servers.length > 0 && (
            <Group
              title="MCP"
              action={
                removableCopies > 1 && (
                  <Act
                    icon="Trash2"
                    variant="destructive"
                    disabled={copies.busy}
                    className="@max-5xl:hidden"
                    onClick={() => void removeAll()}
                  >
                    Remove {removableCopies} copies
                  </Act>
                )
              }
            >
              {servers.map(({ server, places }) => (
                <ServerLine
                  key={server.id}
                  server={server}
                  places={places}
                  state={mcp.health.get(server.id)?.state}
                  targets={targets}
                  busy={copies.busy}
                  onRemove={() => void copies.run(server.id, places)}
                />
              ))}
            </Group>
          )}
          {skills.length > 0 && (
            <Group title="Skills">
              {skills.map((skill) => (
                <SkillLine
                  key={`${skill.source.sourceId}/${skill.directory}`}
                  skill={skill}
                  project={names.get(skill.source.sourceId) ?? "Project"}
                  onRemove={() => setConfirming({ skill })}
                  onSwap={() => void dropMine(skill.name)}
                />
              ))}
            </Group>
          )}
          {repeated.length > 0 && (
            <Group title="Instructions">
              {repeated.map((line) => (
                <Row
                  key={JSON.stringify([line.text, line.keep, line.copy])}
                  icon={ICON.doc}
                  name={line.text}
                  keep={homeChip(line.keep, line.keepName)}
                  copy={homeChip(line.copy, line.copyName)}
                  actions={
                    <Actions
                      what="this line"
                      onSwap={() => void dropLine(line, line.keep)}
                      onRemove={() => void dropLine(line, line.copy)}
                    />
                  }
                />
              ))}
            </Group>
          )}
          {failures.length > 0 && (
            <div className="px-5 py-4 @max-5xl:px-4">
              <Failed
                error={`${failures.length === 1 ? "One place" : `${failures.length} places`} could not be read: ${failures[0]}`}
                retry={retry}
              />
            </div>
          )}
          {searching ? (
            <RowSkeletons rows={nothing ? 6 : 2} className="h-11 @max-5xl:h-18 @max-5xl:px-4" />
          ) : (
            nothing && failures.length === 0 && <Nothing>Nothing is set up twice.</Nothing>
          )}
        </div>
        {removableCopies > 1 && (
          <div className="shrink-0 border-t border-border bg-card px-4 py-2 @5xl:hidden">
            <Act
              icon="Trash2"
              variant="destructive"
              disabled={copies.busy}
              className="h-12 w-full"
              onClick={() => void removeAll()}
            >
              Remove {removableCopies} MCP copies
            </Act>
          </div>
        )}
      </div>
      <Confirm
        open={confirming !== null}
        title="Delete the project's copy?"
        body={`This deletes ${confirming?.skill.name ?? ""} from ${names.get(confirming?.skill.source.sourceId ?? "") ?? "the project"}: ${confirming?.skill.directory ?? ""} goes from the checkout. Agents use your own copy instead. Only Git can bring it back.`}
        no={{ icon: "X", label: "Cancel" }}
        yes={{ icon: "Trash2", label: "Delete" }}
        onAnswer={(yes) => {
          const asked = confirming;
          setConfirming(null);
          if (!yes || asked === null) return;
          const { source, directory } = asked.skill;
          void run(async () => {
            await removeSkill.mutateAsync({ source, directory });
            return null;
          });
        }}
      />
    </>
  );
}
type Asked = { skill: DuplicateSkill };

const KEEP = "w-48 shrink-0 @max-5xl:hidden";
const COPY = "w-60 shrink-0 @max-5xl:hidden";
const END = "w-60 shrink-0 @max-5xl:hidden";

function Group({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <div className="flex min-h-12 items-end gap-3 px-5 pb-2 @max-5xl:px-4">
        <h2 className="flex-1 truncate text-[15px] font-semibold">{title}</h2>
        {action}
      </div>
      <ul>{children}</ul>
    </section>
  );
}

/** One thing kept twice: which copy stays, which one can go. */
function Row({
  icon,
  name,
  keep,
  copy,
  note,
  actions,
  below,
}: {
  icon: string;
  name: string;
  keep: ReactNode;
  copy: ReactNode;
  note?: string;
  actions: ReactNode;
  below?: ReactNode;
}) {
  return (
    <li className="border-b border-border">
      <div className="flex min-h-11 min-w-0 items-center gap-3 px-5 @max-5xl:min-h-18 @max-5xl:px-4">
        <Icon
          name={icon}
          className="size-3.5 shrink-0 text-muted-foreground @max-5xl:hidden"
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="truncate font-medium" title={name}>
            {name}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 @5xl:hidden">
            {keep}
            <Icon
              name="ChevronRight"
              className="size-3 shrink-0 text-muted-foreground"
              aria-hidden
            />
            {copy}
          </span>
        </div>
        <span className={cn("flex min-w-0", KEEP)}>{keep}</span>
        <span className={cn("flex min-w-0", COPY)}>{copy}</span>
        <span className="flex shrink-0 items-center justify-end gap-1 @5xl:w-60">
          {note !== undefined && (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground @max-5xl:hidden"
              title={note}
            >
              {note}
            </span>
          )}
          {actions}
        </span>
      </div>
      {below}
    </li>
  );
}

function IconAct({
  icon,
  label,
  danger = false,
  disabled = false,
  pressed,
  className,
  onClick,
}: {
  icon: string;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  className?: string;
  onClick: () => void;
}) {
  return (
    <Hint label={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        tone={danger ? "danger" : "muted"}
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        className={cn("size-7", TOUCH, className)}
        onClick={onClick}
      >
        <Icon name={icon} className="size-3.5" aria-hidden />
      </Button>
    </Hint>
  );
}

const Actions = ({
  what,
  onSwap,
  onRemove,
}: {
  what: string;
  onSwap: () => void;
  onRemove: () => void;
}) => (
  <>
    <IconAct
      icon="ai/swap"
      label="Keep the other one"
      onClick={onSwap}
      className="@max-5xl:hidden"
    />
    <IconAct
      icon="Trash2"
      danger
      label={`Remove the copy of ${what}`}
      onClick={onRemove}
      className="@max-5xl:text-destructive-text"
    />
  </>
);

function ServerLine({
  server,
  places,
  state,
  targets,
  busy,
  onRemove,
}: {
  server: McpServer;
  places: readonly LocalServer[];
  state: McpHealth["state"] | undefined;
  targets: Parameters<typeof Places>[0]["targets"];
  busy: boolean;
  onRemove: () => void;
}) {
  const other = places.find(({ name }) => name.toLowerCase() !== server.name.toLowerCase());
  const note =
    state === "sign-in"
      ? "bb is signed out"
      : state === "approval"
        ? "bb's copy needs approval"
        : state === "unreachable"
          ? "bb's copy does not answer"
          : other !== undefined
            ? `Called "${other.name}" there`
            : undefined;
  return (
    <Row
      icon={ICON.mcp}
      name={server.name}
      keep={
        <IconChip
          name={ICON.mcp}
          tone={state === "ok" || state === undefined ? undefined : "warning"}
        >
          bb
        </IconChip>
      }
      copy={<Places places={places} targets={targets} />}
      {...(note === undefined ? {} : { note })}
      actions={
        // The agent's copy is the only one that works until bb's is signed in.
        state === "sign-in" ? (
          <SignInButton connection={server.id} />
        ) : (
          <IconAct
            className="@max-5xl:text-destructive-text"
            icon="Trash2"
            danger
            disabled={busy || state !== "ok"}
            label={`Remove the copy of ${server.name}`}
            onClick={onRemove}
          />
        )
      }
    />
  );
}

function SkillLine({
  skill,
  project,
  onSwap,
  onRemove,
}: {
  skill: DuplicateSkill;
  project: string;
  onSwap: () => void;
  onRemove: () => void;
}) {
  const [comparing, setComparing] = useState(false);
  return (
    <Row
      icon={ICON.skill}
      name={skill.name}
      keep={<IconChip name={ICON.skill}>Yours</IconChip>}
      copy={<IconChip name={ICON.project}>{project}</IconChip>}
      note={
        skill.differing === 0
          ? "Same text"
          : `${skill.differing} ${skill.differing === 1 ? "line differs" : "lines differ"}`
      }
      actions={
        <>
          {skill.differing > 0 && (
            <IconAct
              icon="ai/diff"
              label="Compare"
              pressed={comparing}
              onClick={() => setComparing(!comparing)}
            />
          )}
          <Actions what={skill.name} onSwap={onSwap} onRemove={onRemove} />
        </>
      }
      below={comparing && <Compared skill={skill} project={project} />}
    />
  );
}

function Compared({ skill, project }: { skill: DuplicateSkill; project: string }) {
  const mine = useRpcQuery("catalogFile", { skill: skill.name, path: "SKILL.md" });
  const theirs = useRpcQuery("readDocument", {
    ...skill.source,
    path: `${skill.directory}/SKILL.md`,
  });
  const failed = [mine, theirs].filter(({ isLoadingError }) => isLoadingError);
  return (
    <div className="px-5 pb-4 @max-5xl:px-4">
      {failed.length > 0 ? (
        <Failed
          error={messageOf(failed[0]!.error)}
          retry={() => failed.forEach((read) => void read.refetch())}
        />
      ) : mine.data === undefined || theirs.data === undefined ? (
        <TextSkeleton lines={3} />
      ) : (
        <Suspense fallback={<TextSkeleton lines={3} />}>
          <DiffCard
            path={`${skill.name}/SKILL.md`}
            note={`Yours, then ${project}'s`}
            before={mine.data.content ?? ""}
            after={theirs.data.content}
          />
        </Suspense>
      )}
    </div>
  );
}
