import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalProviderModelPickerRouting } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { ThreadRequest } from "./lib/types";
import { missingAgentSettings } from "./lib/rule-draft";
import { Button } from "@bb-plugins/ui/button";
import { Label } from "@bb-plugins/ui/label";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";

const targetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reuse"), environmentId: z.string() }),
  z.object({ type: z.literal("project-default") }),
  z.object({
    type: z.literal("host"),
    hostId: z.string().optional(),
    workspace: z.object({ type: z.string() }),
  }),
  z.object({
    type: z.literal("provider"),
    environmentProviderId: z.string(),
    machine: z.object({ type: z.literal("existing"), hostId: z.string() }),
    inputs: z.object({ path: z.string().optional() }).nullable().optional(),
  }),
]);
const reasoningSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
const permissionSchema = z.enum(["auto", "full", "accept-edits"]);

function describeTarget(environment: unknown) {
  const target = targetSchema.safeParse(environment);
  let routing: ExperimentalProviderModelPickerRouting | undefined;
  let label = environment ? "Saved folder configuration" : "No folder chosen";
  if (target.success) {
    switch (target.data.type) {
      case "reuse":
        routing = { kind: "environment", environmentId: target.data.environmentId };
        label = "Saved shared folder";
        break;
      case "provider":
        routing = { kind: "host", hostId: target.data.machine.hostId };
        label = target.data.inputs?.path ?? target.data.environmentProviderId;
        break;
      case "host":
        if (target.data.hostId) routing = { kind: "host", hostId: target.data.hostId };
        label =
          target.data.workspace.type === "managed-worktree" ? "Fresh worktree" : "Saved folder";
        break;
      case "project-default":
        label = "Project default";
        break;
    }
  }
  return { routing, label };
}

/** What the section is set to, and what it still needs. */
function AgentSummary({
  value,
  target,
  loadingMachine,
  loadingDefaults,
  missing,
  error,
  errorId,
}: {
  value: ThreadRequest;
  target: string;
  loadingMachine: boolean;
  /** The project's saved model is on its way, so its absence says nothing yet. */
  loadingDefaults: boolean;
  missing: readonly string[];
  error: string | undefined;
  errorId: string;
}) {
  const model = value.model
    ? `${value.providerId} · ${value.model} · ${String(value.reasoningLevel ?? "default")} reasoning`
    : "No model chosen.";
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {loadingDefaults ? (
        <Skeleton className="h-4 w-48" aria-label="Loading the project's model" />
      ) : (
        <p className="truncate" title={model}>
          {model}
        </p>
      )}
      <div className="truncate" title={target}>
        {target}
        {loadingMachine ? (
          <>
            {" · "}
            <Skeleton
              className="inline-block h-3 w-20 align-middle"
              aria-label="Loading the machine's name"
            />
          </>
        ) : null}
      </div>
      {error !== undefined ? (
        <p id={errorId} className="text-destructive-text">
          {error}
        </p>
      ) : missing.length > 0 && !loadingDefaults ? (
        <p className="text-warning-text">Not set: choose a {missing.join(", ")}.</p>
      ) : null}
    </div>
  );
}

type Machines = Awaited<ReturnType<ReturnType<typeof useSdk>["hosts"]["list"]>>;
type Projects = Awaited<ReturnType<ReturnType<typeof useSdk>["projects"]["list"]>>;
type Routing = ExperimentalProviderModelPickerRouting | undefined;

/** Every agent setting counts as chosen once the user or project defaults set it. */
function explicitInputSources(): ThreadRequest["executionInputSources"] {
  return {
    providerId: "explicit",
    model: "explicit",
    reasoningLevel: "explicit",
    serviceTier: "explicit",
    permissionMode: "explicit",
  };
}

/**
 * The request saves over RPC, which refuses `undefined`: a cleared field is
 * left out instead, so the thread takes bb's default for it.
 */
function withoutUndefined(request: ThreadRequest): ThreadRequest {
  return Object.fromEntries(
    Object.entries(request).filter(([, field]) => field !== undefined),
  ) as ThreadRequest;
}

function machineName(machines: Machines, hostId: string, fallback: string): string {
  return machines.find((machine) => machine.id === hostId)?.name ?? fallback;
}

/** The machine a target's label must name, so two machines' worktrees read apart. */
function labelledMachine(routing: Routing, label: string): string | null {
  return routing?.kind === "host" && ["Fresh worktree", "Saved folder"].includes(label)
    ? routing.hostId
    : null;
}

/**
 * One list from bb, read when first wanted and again for each new `attempt`.
 * `items` is undefined until the first answer and stays through later reads.
 */
function useList<Items>(
  wanted: boolean,
  attempt: number,
  read: (signal: AbortSignal) => Promise<Items>,
) {
  const [items, setItems] = useState<Items>();
  // Naming the attempt that failed lets the next one start without its failure.
  const [failedAttempt, setFailedAttempt] = useState<number | null>(null);

  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    void read(controller.signal).then(
      (answer) => {
        if (controller.signal.aborted) return undefined;
        setItems(answer);
        return setFailedAttempt(null);
      },
      () => {
        if (!controller.signal.aborted) setFailedAttempt(attempt);
      },
    );
    return () => controller.abort();
  }, [wanted, read, attempt]);

  return { items, failed: failedAttempt === attempt };
}

const NO_MACHINES: Machines = [];
const NO_PROJECTS: Projects = [];

/** Machines and projects for the open section, and machines for a summary that names one. */
function usePickerData(editing: boolean, namesMachine: boolean) {
  const sdk = useSdk();
  const [attempt, setAttempt] = useState(0);
  const [wasEditing, setWasEditing] = useState(editing);
  // Opening the section reads both lists again. Closing it reads nothing.
  if (editing !== wasEditing) {
    setWasEditing(editing);
    if (editing) setAttempt(attempt + 1);
  }
  const machines = useList(
    editing || namesMachine,
    attempt,
    useCallback((signal: AbortSignal) => sdk.hosts.list({ signal }), [sdk]),
  );
  const projects = useList(
    editing,
    attempt,
    useCallback(
      (signal: AbortSignal) => sdk.projects.list({ includePersonal: true, signal }),
      [sdk],
    ),
  );
  return {
    // Undefined only while loading: after a failure the labels fall back to what the rule saved.
    machines: machines.items ?? (machines.failed ? NO_MACHINES : undefined),
    projects: projects.items ?? (projects.failed ? NO_PROJECTS : undefined),
    failed: projects.failed ? "projects" : machines.failed ? "machines" : null,
    retry: () => setAttempt((current) => current + 1),
  };
}

/**
 * Choosing a project clears its folder and model, then fills in the project's
 * agent defaults. A later project or folder choice discards a slower answer.
 */
function useProjectDefaults(value: ThreadRequest, onChange: (value: ThreadRequest) => void) {
  const sdk = useSdk();
  const [error, setError] = useState<string | null>(null);
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  async function changeProject(projectId: string) {
    const current = ++generation.current;
    const next = { ...value, projectId, environment: undefined, model: "" };
    onChange(next);
    setLoadingDefaults(true);
    setError(null);
    try {
      const defaults = await sdk.projects.defaultExecutionOptions({
        projectId,
        signal: AbortSignal.timeout(10_000),
      });
      if (generation.current !== current) return;
      if (defaults)
        onChange({
          ...next,
          ...defaults,
          sessionOptions: undefined,
          executionInputSources: explicitInputSources(),
        });
      else setError("This project has no saved agent defaults. Choose a model below.");
    } catch {
      if (generation.current === current)
        setError(
          "Could not load agent defaults. Choose a model below or select the project again.",
        );
    } finally {
      if (generation.current === current) setLoadingDefaults(false);
    }
  }

  /** A folder choice supersedes any defaults still loading. */
  function cancelDefaults() {
    generation.current++;
    setLoadingDefaults(false);
  }

  return { loadingDefaults, error, changeProject, cancelDefaults };
}

/** Rows held open in a menu whose options are still loading. */
function LoadingOptions({ label }: { label: string }) {
  return (
    <output className="flex flex-col gap-3 px-2 py-2">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-4 w-32" />
    </output>
  );
}

function ProjectField({
  fieldId,
  value,
  projects,
  validationError,
  errorId,
  onSelect,
}: {
  fieldId: string;
  value: ThreadRequest;
  projects: Projects | undefined;
  validationError: string | undefined;
  errorId: string;
  onSelect: (projectId: string) => void;
}) {
  const savedElsewhere =
    projects !== undefined &&
    Boolean(value.projectId) &&
    !projects.some((item) => item.id === value.projectId);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={`${fieldId}-project`} className="text-xs font-medium">
        Project
      </Label>
      <Select value={value.projectId || undefined} onValueChange={onSelect}>
        <SelectTrigger
          id={`${fieldId}-project`}
          className="min-w-0"
          aria-invalid={validationError !== undefined && !value.projectId}
          aria-describedby={validationError === undefined ? undefined : errorId}
        >
          {projects === undefined && value.projectId ? (
            <SelectValue>
              <Skeleton className="h-4 w-32" aria-label="Loading the project's name" />
            </SelectValue>
          ) : (
            <SelectValue placeholder="Choose a project" />
          )}
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {savedElsewhere ? (
              <SelectItem value={value.projectId}>{value.projectId} (saved)</SelectItem>
            ) : null}
            {projects === undefined ? <LoadingOptions label="Loading projects" /> : null}
            {projects?.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}

function FolderField({
  fieldId,
  disabled,
  target,
  hosts,
  machines,
  onPickHost,
}: {
  fieldId: string;
  disabled: boolean;
  target: string;
  /** Undefined while the lists the choices come from are loading. */
  hosts: readonly string[] | undefined;
  machines: Machines;
  onPickHost: (hostId: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={`${fieldId}-workspace`} className="text-xs font-medium">
        Folder
      </Label>
      <Select
        value="saved"
        disabled={disabled}
        onValueChange={(hostId) => {
          if (hostId !== "saved") onPickHost(hostId);
        }}
      >
        <SelectTrigger id={`${fieldId}-workspace`} className="min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectItem value="saved">{target}</SelectItem>
            {hosts === undefined ? <LoadingOptions label="Loading folders" /> : null}
            {hosts?.map((hostId) => (
              <SelectItem key={hostId} value={hostId}>
                Fresh worktree · {machineName(machines, hostId, "Saved project machine")}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}

function AgentPickers({
  value,
  routing,
  disabled,
  onChange,
}: {
  value: ThreadRequest;
  routing: Routing;
  disabled: boolean;
  onChange: (value: ThreadRequest) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-xs font-medium">Model &amp; reasoning</p>
        <ProviderModelPicker
          className="max-w-full max-md:min-h-11 pointer-coarse:min-h-11"
          disabled={disabled}
          routing={routing}
          value={{
            providerId: value.providerId,
            model: value.model,
            reasoningLevel: reasoningSchema.catch("high").parse(value.reasoningLevel),
            ...(typeof value.serviceTier === "string" ? { serviceTier: value.serviceTier } : {}),
          }}
          onChange={(next) =>
            onChange({
              ...value,
              ...next,
              serviceTier: next.serviceTier,
              ...(next.providerId !== value.providerId
                ? { sessionOptions: undefined, permissionMode: "auto" }
                : {}),
              executionInputSources: explicitInputSources(),
            })
          }
        />
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium">Permissions</p>
        <PermissionModePicker
          routing={routing}
          disabled={disabled}
          providerId={value.providerId}
          value={permissionSchema.catch("auto").parse(value.permissionMode)}
          onChange={(permissionMode) =>
            onChange({
              ...value,
              permissionMode,
              executionInputSources: explicitInputSources(),
            })
          }
        />
      </div>
    </div>
  );
}

/** Where a rule's threads run, with the machine once its name has loaded. */
function targetName(label: string, machineId: string | null, machines: Machines | undefined) {
  return machineId === null || machines === undefined
    ? label
    : `${label} · ${machineName(machines, machineId, "Selected machine")}`;
}

/** Machines a rule's threads can run on: where the project is, or any for a personal one. */
function projectHosts(project: Projects[number] | undefined, machines: Machines): string[] {
  const hosts = new Set(project?.sources.map((source) => source.hostId));
  return project?.kind === "personal" ? [...hosts, ...machines.map((item) => item.id)] : [...hosts];
}

function ListFailure({ failed, onRetry }: { failed: string | null; onRetry: () => void }) {
  if (failed === null) return null;
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 text-xs text-destructive-text"
    >
      <span className="min-w-0 truncate" title={`Could not load ${failed}.`}>
        Could not load {failed}.
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}

/**
 * The rule's agent settings. The caller owns whether the section is open, so the
 * choice survives bb remounting the panel, and owns the save-time `error`.
 */
export function ExecutionSettings({
  fieldId,
  value,
  savedRequest,
  open: editing,
  onOpenChange: setEditing,
  error: validationError,
  errorId,
  onChange: emit,
}: {
  /** Prefix for control ids; the project picker is `${fieldId}-project`. */
  fieldId: string;
  value: ThreadRequest;
  /** The saved rule's settings, whose folder an unchanged project keeps. */
  savedRequest: ThreadRequest | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  error?: string;
  errorId: string;
  onChange: (value: ThreadRequest) => void;
}) {
  const onChange = (next: ThreadRequest) => emit(withoutUndefined(next));
  const { routing, label } = describeTarget(value.environment);
  const machineId = labelledMachine(routing, label);
  const { machines, projects, failed, retry } = usePickerData(editing, machineId !== null);
  const { loadingDefaults, error, changeProject, cancelDefaults } = useProjectDefaults(
    value,
    onChange,
  );
  const target = targetName(label, machineId, machines);
  const project = projects?.find((item) => item.id === value.projectId);

  function pickHost(hostId: string) {
    cancelDefaults();
    const environment = {
      type: "host",
      hostId: hostId,
      workspace:
        project?.kind === "personal"
          ? { type: "personal" }
          : { type: "managed-worktree", baseBranch: { kind: "default" } },
    };
    onChange({ ...value, environment });
  }

  return (
    <section
      className="flex min-w-0 flex-col gap-3 border-t border-border pt-4"
      aria-label="Agent settings"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Agent settings</h3>
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing(!editing)}>
          {editing ? "Close agent settings" : "Change agent settings"}
        </Button>
      </div>
      <AgentSummary
        value={value}
        target={target}
        loadingMachine={machineId !== null && machines === undefined}
        loadingDefaults={loadingDefaults}
        missing={missingAgentSettings(value, savedRequest)}
        error={validationError}
        errorId={errorId}
      />
      {editing ? (
        <div className="flex flex-col gap-3">
          <div className="grid min-w-0 grid-cols-1 gap-3 @min-[480px]:grid-cols-2">
            <ProjectField
              fieldId={fieldId}
              value={value}
              projects={projects}
              validationError={validationError}
              errorId={errorId}
              onSelect={(projectId) => void changeProject(projectId)}
            />
            <FolderField
              fieldId={fieldId}
              disabled={!value.projectId}
              target={target}
              hosts={projects && machines ? projectHosts(project, machines) : undefined}
              machines={machines ?? NO_MACHINES}
              onPickHost={pickHost}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {value.projectId
              ? "Saved checkout settings are preserved. Fresh worktrees create a separate checkout for each review."
              : "Choose a project first. Folder, model, and permissions depend on it."}
          </p>
          <AgentPickers
            value={value}
            routing={routing}
            disabled={loadingDefaults || !value.projectId || !routing}
            onChange={onChange}
          />
          <ListFailure failed={failed} onRetry={retry} />
          {error ? (
            <p role="alert" className="text-xs text-destructive-text">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
