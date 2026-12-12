import { useCallback, useEffect, useRef, useState } from "react";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderModelPicker as ProviderModelPicker,
  experimental_useProviders as useProviders,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalProviderModelPickerRouting,
  ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import type { ThreadRequest } from "./lib/types";
import { missingAgentSettings } from "./lib/rule-draft";
import {
  type PermissionMode,
  markSources,
  settlePermission,
  withoutUndefined,
} from "./lib/execution-request";
import { Button } from "@bb-plugins/ui/button";
import { Label } from "@bb-plugins/ui/label";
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
const PERMISSION_LABELS: Record<PermissionMode, string> = {
  auto: "Approve for me",
  "accept-edits": "Accept Edits",
  full: "Full Access",
};
const PERMISSION_MODES = Object.keys(PERMISSION_LABELS) as PermissionMode[];
const MODEL_FIELDS = ["providerId", "model", "reasoningLevel", "serviceTier"] as const;
/** A picker change this soon after the user touched the picker is the user's choice. */
const USER_INTENT_MS = 1_000;

/**
 * The rule's folder label and where its pickers read the live catalog. A
 * project-default target, or none yet, routes by project: a review with no
 * folder runs where the project's new threads run.
 */
function describeTarget(environment: unknown, projectId: string) {
  const target = targetSchema.safeParse(environment);
  const projectRouting: ExperimentalProviderModelPickerRouting | undefined = projectId
    ? { kind: "project", projectId }
    : undefined;
  let routing: ExperimentalProviderModelPickerRouting | undefined = environment
    ? undefined
    : projectRouting;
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
        routing = projectRouting;
        label = "Project default";
        break;
    }
  }
  return { routing, label };
}

/** What the section is set to, and what it still needs. */
function AgentSummary({
  value,
  targetLabel,
  missing,
  error,
  errorId,
}: {
  value: ThreadRequest;
  targetLabel: string;
  missing: readonly string[];
  error: string | undefined;
  errorId: string;
}) {
  const model = value.model
    ? `${value.providerId} · ${value.model} · ${String(value.reasoningLevel ?? "default")} reasoning`
    : "No model chosen.";
  return (
    <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      <p className="truncate" title={model}>
        {model}
      </p>
      <p className="truncate" title={targetLabel}>
        {targetLabel}
      </p>
      {error !== undefined ? (
        <p id={errorId} className="text-destructive-text">
          {error}
        </p>
      ) : missing.length > 0 ? (
        <p className="text-warning-text">Not set: choose a {missing.join(", ")}.</p>
      ) : null}
    </div>
  );
}

type Machines = Awaited<ReturnType<ReturnType<typeof useSdk>["hosts"]["list"]>>;
type Projects = Awaited<ReturnType<ReturnType<typeof useSdk>["projects"]["list"]>>;
type Routing = ExperimentalProviderModelPickerRouting | undefined;

type ModesOf = (providerId: string) => readonly string[] | undefined;

/** The permission modes bb reports for a provider; undefined until known. */
function usePermissionModes(): ModesOf {
  const { status, providers } = useProviders();
  return useCallback(
    (providerId: string) =>
      status === "ready"
        ? providers.find((provider) => provider.id === providerId)?.capabilities.permissionModes
        : undefined,
    [status, providers],
  );
}

/**
 * bb's pickers report the user's choices and their own catalog corrections
 * through the same callback. A pointer, key or click inside the picker just
 * before a change marks it as the user's.
 */
function useUserIntent() {
  const last = useRef(Number.NEGATIVE_INFINITY);
  const mark = useCallback(() => {
    last.current = Date.now();
  }, []);
  const isUser = useCallback(() => Date.now() - last.current < USER_INTENT_MS, []);
  const handlers = {
    onPointerDownCapture: mark,
    onPointerUpCapture: mark,
    onKeyDownCapture: mark,
    onClickCapture: mark,
  };
  return { handlers, isUser };
}

function machineName(machines: Machines, hostId: string, fallback: string): string {
  return machines.find((machine) => machine.id === hostId)?.name ?? fallback;
}

/** A host target names its machine, so two machines' worktrees read apart. */
function labelTarget(routing: Routing, label: string, machines: Machines): string {
  if (routing?.kind !== "host" || !["Fresh worktree", "Saved folder"].includes(label)) return label;
  return `${label} · ${machineName(machines, routing.hostId, "Selected machine")}`;
}

/** Machines and projects, loaded each time the section opens. */
function usePickerData(editing: boolean) {
  const sdk = useSdk();
  const [machines, setMachines] = useState<Machines>([]);
  const [projects, setProjects] = useState<Projects>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) return;
    const controller = new AbortController();
    void sdk.hosts
      .list({ signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) setMachines(items);
        return items;
      })
      .catch(() => undefined);
    void sdk.projects
      .list({ includePersonal: true, signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted) setProjects(items);
        return items;
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Could not load projects. Close and reopen agent settings to retry.");
      });
    return () => controller.abort();
  }, [sdk, editing]);

  return { machines, projects, error, setError };
}

/**
 * Choosing a project clears its folder and model, then fills in the project's
 * saved agent defaults. Neither keeps a permission the user did not pick here:
 * it resets to the provider's least permissive mode. A later project or
 * folder choice, or closing the editor, aborts a slower read.
 */
function useProjectDefaults(
  value: ThreadRequest,
  onChange: (value: ThreadRequest) => void,
  setError: (error: string | null) => void,
  modesOf: ModesOf,
) {
  const sdk = useSdk();
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const generation = useRef(0);
  const reads = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      generation.current++;
      reads.current?.abort();
    },
    [],
  );

  async function changeProject(projectId: string) {
    reads.current?.abort();
    const controller = new AbortController();
    reads.current = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const current = ++generation.current;
    const next = settlePermission(
      {
        ...value,
        projectId,
        environment: undefined,
        model: "",
        sessionOptions: undefined,
        executionInputSources: markSources(value, ["model"], false),
      },
      modesOf(value.providerId),
    );
    onChange(next);
    setLoadingDefaults(true);
    setError(null);
    try {
      const defaults = await sdk.projects.defaultExecutionOptions({
        projectId,
        signal: controller.signal,
      });
      if (generation.current !== current) return;
      if (defaults) {
        const { permissionMode: _saved, ...chosen } = defaults;
        const filled = { ...next, ...chosen };
        filled.executionInputSources = markSources(filled, MODEL_FIELDS, false);
        onChange(settlePermission(filled, modesOf(chosen.providerId)));
      } else setError("This project has no saved agent defaults. Choose a model below.");
    } catch {
      if (generation.current === current)
        setError(
          "Could not load agent defaults. Choose a model below or select the project again.",
        );
    } finally {
      clearTimeout(timeout);
      if (generation.current === current) setLoadingDefaults(false);
    }
  }

  /** A folder choice supersedes any defaults still loading. */
  function cancelDefaults() {
    generation.current++;
    reads.current?.abort();
    setLoadingDefaults(false);
  }

  return { loadingDefaults, changeProject, cancelDefaults };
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
  projects: Projects;
  validationError: string | undefined;
  errorId: string;
  onSelect: (projectId: string) => void;
}) {
  const projectName = projects.find((item) => item.id === value.projectId)?.name ?? value.projectId;
  const savedElsewhere =
    Boolean(value.projectId) && !projects.some((item) => item.id === value.projectId);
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
          <SelectValue placeholder="Choose a project" />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {savedElsewhere ? (
              <SelectItem value={value.projectId}>{projectName} (saved)</SelectItem>
            ) : null}
            {projects.map((item) => (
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
  targetLabel,
  hosts,
  machines,
  onPickHost,
}: {
  fieldId: string;
  disabled: boolean;
  targetLabel: string;
  hosts: readonly string[];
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
            <SelectItem value="saved">{targetLabel}</SelectItem>
            {hosts.map((hostId) => (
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

/** The user picks the permission when SlopCop cannot choose a safe one. */
function PendingPermission({
  modes,
  disabled,
  onPick,
}: {
  modes: readonly string[] | undefined;
  disabled: boolean;
  onPick: (mode: PermissionMode) => void;
}) {
  const options = PERMISSION_MODES.filter((mode) => modes?.includes(mode) ?? true);
  return (
    <Select disabled={disabled} onValueChange={(mode) => onPick(mode as PermissionMode)}>
      <SelectTrigger aria-label="Permission mode" className="min-w-0">
        <SelectValue placeholder="Choose permissions" />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.map((mode) => (
            <SelectItem key={mode} value={mode}>
              {PERMISSION_LABELS[mode]}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

function AgentPickers({
  value,
  routing,
  disabled,
  modesOf,
  onChange,
}: {
  value: ThreadRequest;
  routing: Routing;
  disabled: boolean;
  modesOf: ModesOf;
  onChange: (value: ThreadRequest) => void;
}) {
  const model = useUserIntent();
  const permission = useUserIntent();
  const permissionMode = PERMISSION_MODES.find((mode) => mode === value.permissionMode);

  function changeModel(next: ExperimentalProviderModelPickerValue) {
    const changed = MODEL_FIELDS.filter((field) => next[field] !== value[field]);
    let request: ThreadRequest = {
      ...value,
      ...next,
      serviceTier: next.serviceTier,
      executionInputSources: markSources(value, changed, model.isUser()),
    };
    if (next.providerId !== value.providerId)
      request = settlePermission(
        { ...request, sessionOptions: undefined },
        modesOf(next.providerId),
      );
    onChange(request);
  }

  function changePermission(mode: PermissionMode, user: boolean) {
    // bb answers a mode its provider lacks with Full Access; only the user grants it.
    const granted = user || mode !== "full";
    onChange({
      ...value,
      permissionMode: granted ? mode : undefined,
      executionInputSources: markSources(value, ["permissionMode"], user),
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="flex min-w-0 flex-col gap-1" {...model.handlers}>
        <p className="text-xs font-medium">Model &amp; reasoning</p>
        <ProviderModelPicker
          disabled={disabled}
          routing={routing}
          value={{
            providerId: value.providerId,
            model: value.model,
            // No level yet: bb fills the model's default, which is then saved as shown.
            reasoningLevel: typeof value.reasoningLevel === "string" ? value.reasoningLevel : "",
            ...(typeof value.serviceTier === "string" ? { serviceTier: value.serviceTier } : {}),
          }}
          onChange={changeModel}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-1" {...permission.handlers}>
        <p className="text-xs font-medium">Permissions</p>
        {permissionMode ? (
          <PermissionModePicker
            routing={routing}
            disabled={disabled}
            providerId={value.providerId}
            value={permissionMode}
            onChange={(mode) => changePermission(mode, permission.isUser())}
          />
        ) : (
          <PendingPermission
            modes={modesOf(value.providerId)}
            disabled={disabled}
            onPick={(mode) => changePermission(mode, true)}
          />
        )}
      </div>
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
  const modesOf = usePermissionModes();
  const { machines, projects, error, setError } = usePickerData(editing);
  const { loadingDefaults, changeProject, cancelDefaults } = useProjectDefaults(
    value,
    onChange,
    setError,
    modesOf,
  );
  const { routing, label } = describeTarget(value.environment, value.projectId);
  const targetLabel = labelTarget(routing, label, machines);
  const project = projects.find((item) => item.id === value.projectId);
  const hosts = [...new Set(project?.sources.map((source) => source.hostId) ?? [])];
  if (project?.kind === "personal") hosts.push(...machines.map((machine) => machine.id));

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
        targetLabel={targetLabel}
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
              targetLabel={targetLabel}
              hosts={hosts}
              machines={machines}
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
            modesOf={modesOf}
            onChange={onChange}
          />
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
