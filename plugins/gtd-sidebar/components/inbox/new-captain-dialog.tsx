import { useEffect, useId, useState, type FormEvent } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useSidebarThreads as useSidebarThreads,
  type PluginSidebarThreadsState,
} from "@get-bb/plugin-sdk/app";
import { CompactButton as Button } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb-plugins/ui/dialog";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Field, FieldError, FieldLabel, FieldLegend, FieldSet } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { cn } from "@bb-plugins/ui/utils";
import { FailedRead, MenuShimmer } from "../shimmer";
import { useTimedRead } from "../../hooks/use-list-gate";
import { CAPTAIN_PLUGIN_ID, captainContract } from "../../lib/captain-contract";
import { newCaptainProblems, type RepoChoice } from "../../lib/new-captain";
import { SIDEBAR_LIFECYCLES } from "../../lib/settled-threads";

/** Which form is open: the project it was opened from, if any, starts picked. */
export interface NewCaptainRequest {
  /** Bumped on every open, so each open starts a fresh form. */
  seq: number;
  projectId: string | null;
}

/**
 * New Captain: a name and the repos it directs, picked from bb's projects.
 * Submitting asks Captain to start one through the path `bb captain new`
 * takes, then opens its thread. Captain's refusals show as they come back.
 */
export function NewCaptainDialog({
  request,
  repos,
  reposStatus,
  onClose,
  onStarted,
}: {
  request: NewCaptainRequest | null;
  repos: readonly RepoChoice[];
  /** bb's thread list, which brings the projects. */
  reposStatus: PluginSidebarThreadsState["status"];
  onClose: () => void;
  onStarted: (threadId: string) => void;
}) {
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {request === null ? null : (
          <NewCaptainForm
            key={request.seq}
            initialProjectId={request.projectId}
            repos={repos}
            reposStatus={reposStatus}
            onCancel={onClose}
            onStarted={onStarted}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

type Shown = "none" | "problems";

export function NewCaptainForm({
  initialProjectId,
  repos,
  reposStatus,
  onCancel,
  onStarted,
}: {
  initialProjectId: string | null;
  repos: readonly RepoChoice[];
  /** bb's thread list, which brings the projects. */
  reposStatus: PluginSidebarThreadsState["status"];
  onCancel: () => void;
  onStarted: (threadId: string) => void;
}) {
  const nameId = useId();
  const nameErrorId = useId();
  const reposId = useId();
  const reposErrorId = useId();
  const [name, setName] = useState("");
  /** Ends the Retry that is out. */
  const [endRetry, setEndRetry] = useState(() => () => {});
  const read = useTimedRead({
    name: "projects",
    state: reposStatus === "error" ? "failed" : reposStatus,
    retry: () => new Promise<void>((end) => setEndRetry(() => end)),
  });
  // Undefined until the person changes a tick; the project the form was
  // opened from starts ticked once the projects are in.
  const [ticked, setPicked] = useState<readonly string[]>();
  const picked =
    ticked ??
    (initialProjectId !== null && repos.some((repo) => repo.id === initialProjectId)
      ? [initialProjectId]
      : []);
  // Field problems show once a submit has tried, then follow the edits.
  const [shown, setShown] = useState<Shown>("none");
  const [refusal, setRefusal] = useState<readonly string[]>([]);
  const start = useRpcMutation({
    contract: captainContract,
    pluginId: CAPTAIN_PLUGIN_ID,
    method: "newCaptain",
  });
  const blocked = start.isPending || read.state !== "ready";
  const problems = newCaptainProblems(name, picked);
  const nameProblem = shown === "problems" ? problems.name : null;
  const reposProblem = shown === "problems" ? problems.repos : null;

  const toggle = (projectId: string, on: boolean) => {
    const others = picked.filter((id) => id !== projectId);
    setPicked(on ? [...others, projectId] : others);
  };

  const send = async (input: { name: string; repos: string[] }) => {
    try {
      const result = await start.mutate(input);
      if (result.ok) onStarted(result.threadId);
      else setRefusal(result.blockers.map((blocker) => `${blocker.reason}; ${blocker.fix}`));
    } catch (error) {
      setRefusal([error instanceof Error ? error.message : "Captain did not answer."]);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    setShown("problems");
    setRefusal([]);
    if (problems.name !== null || problems.repos !== null) return;
    void send({ name: name.trim(), repos: [...picked] });
  };

  return (
    <form className="flex min-w-0 flex-col gap-4" onSubmit={submit} noValidate>
      <DialogHeader>
        <DialogTitle>New Captain</DialogTitle>
        <DialogDescription>
          A long-lived thread that directs crew threads across the repos you pick.
        </DialogDescription>
      </DialogHeader>
      <Field className="gap-1.5">
        <FieldLabel htmlFor={nameId}>Name</FieldLabel>
        <Input
          id={nameId}
          value={name}
          autoComplete="off"
          placeholder="Plugins"
          aria-invalid={nameProblem !== null || undefined}
          aria-describedby={nameProblem === null ? undefined : nameErrorId}
          onChange={(event) => setName(event.target.value)}
        />
        {nameProblem === null ? null : <FieldError id={nameErrorId}>{nameProblem}</FieldError>}
      </Field>
      <FieldSet
        className="gap-1.5"
        aria-describedby={reposProblem === null ? undefined : reposErrorId}
      >
        <FieldLegend id={reposId} variant="label" className="mb-1.5">
          Repos
        </FieldLegend>
        {read.retrying ? <ProjectsReader shown={reposStatus} onEnd={endRetry} /> : null}
        {read.state === "loading" || read.retrying ? (
          <div className="flex flex-col rounded-md border">
            <MenuShimmer inset="h-9 border-t px-3 first:border-t-0" />
          </div>
        ) : read.state === "failed" ? (
          <FailedRead name={read.name} onRetry={read.retry} />
        ) : repos.length === 0 ? (
          <EmptyState message="No bb projects to pick yet." />
        ) : (
          <ul
            aria-labelledby={reposId}
            className="flex max-h-56 flex-col overflow-y-auto rounded-md border"
          >
            {repos.map((repo) => (
              <RepoRow
                key={repo.id}
                repo={repo}
                checked={picked.includes(repo.id)}
                invalid={reposProblem !== null}
                onCheckedChange={toggle}
              />
            ))}
          </ul>
        )}
        {reposProblem === null ? null : <FieldError id={reposErrorId}>{reposProblem}</FieldError>}
      </FieldSet>
      {refusal.length === 0 ? null : (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col gap-1">
            {refusal.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          onClick={onCancel}
          className="max-md:pointer-coarse:min-h-11"
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={blocked}
          aria-busy={start.isPending || undefined}
          className="max-md:pointer-coarse:min-h-11"
        >
          {start.isPending ? "Starting…" : "Start Captain"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * bb reads its thread list again when a reader mounts on the failed read, so
 * each Retry mounts one. When bb kept a copy of the list, this reader has it at
 * once and the list a moment later, so the Retry ends when the two agree.
 */
function ProjectsReader({
  shown,
  onEnd,
}: {
  shown: PluginSidebarThreadsState["status"];
  onEnd: () => void;
}) {
  const { status } = useSidebarThreads({ experimental_lifecycles: SIDEBAR_LIFECYCLES });
  useEffect(() => {
    if (status !== "loading" && status === shown) onEnd();
  });
  return null;
}

function RepoRow({
  repo,
  checked,
  invalid,
  onCheckedChange,
}: {
  repo: RepoChoice;
  checked: boolean;
  invalid: boolean;
  onCheckedChange: (projectId: string, checked: boolean) => void;
}) {
  const id = useId();
  return (
    <li className="border-t first:border-t-0">
      <label
        htmlFor={id}
        className={cn(
          "flex min-h-9 cursor-pointer items-center gap-2 px-3 text-sm",
          "pointer-coarse:min-h-11 hover:bg-accent",
        )}
      >
        <Checkbox
          id={id}
          checked={checked}
          aria-invalid={invalid || undefined}
          onCheckedChange={(state) => onCheckedChange(repo.id, state === true)}
        />
        <span className="min-w-0 flex-1 truncate">{repo.name}</span>
      </label>
    </li>
  );
}
