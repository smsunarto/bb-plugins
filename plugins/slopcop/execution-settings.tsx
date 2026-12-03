import { useEffect, useRef, useState } from "react";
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
  let label = environment ? "Saved workspace configuration" : "No workspace chosen";
  if (target.success) {
    switch (target.data.type) {
      case "reuse":
        routing = { kind: "environment", environmentId: target.data.environmentId };
        label = "Saved shared workspace";
        break;
      case "provider":
        routing = { kind: "host", hostId: target.data.machine.hostId };
        label = target.data.inputs?.path ?? target.data.environmentProviderId;
        break;
      case "host":
        if (target.data.hostId) routing = { kind: "host", hostId: target.data.hostId };
        label =
          target.data.workspace.type === "managed-worktree" ? "Fresh worktree" : "Saved workspace";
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
  onChange,
}: {
  /** Prefix for control ids; the project picker is `${fieldId}-project`. */
  fieldId: string;
  value: ThreadRequest;
  /** The saved rule's settings, whose workspace an unchanged project keeps. */
  savedRequest: ThreadRequest | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  error?: string;
  errorId: string;
  onChange: (value: ThreadRequest) => void;
}) {
  const sdk = useSdk();
  const [machines, setMachines] = useState<Awaited<ReturnType<typeof sdk.hosts.list>>>([]);
  const [projects, setProjects] = useState<Awaited<ReturnType<typeof sdk.projects.list>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const generation = useRef(0);
  const { routing, label } = describeTarget(value.environment);
  const targetLabel =
    routing?.kind === "host" && ["Fresh worktree", "Saved workspace"].includes(label)
      ? `${label} · ${machines.find((machine) => machine.id === routing.hostId)?.name ?? "Selected machine"}`
      : label;
  const project = projects.find((item) => item.id === value.projectId);
  const hosts = [...new Set(project?.sources.map((source) => source.hostId) ?? [])];
  if (project?.kind === "personal") hosts.push(...machines.map((machine) => machine.id));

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
          executionInputSources: {
            providerId: "explicit",
            model: "explicit",
            reasoningLevel: "explicit",
            serviceTier: "explicit",
            permissionMode: "explicit",
          },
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

  const projectName = projects.find((item) => item.id === value.projectId)?.name ?? value.projectId;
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
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={`${fieldId}-project`} className="text-xs font-medium">
                Project
              </Label>
              <Select
                value={value.projectId || undefined}
                onValueChange={(projectId) => void changeProject(projectId)}
              >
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
                    {value.projectId && !projects.some((item) => item.id === value.projectId) ? (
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
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={`${fieldId}-workspace`} className="text-xs font-medium">
                Workspace
              </Label>
              <Select
                value="saved"
                disabled={!value.projectId}
                onValueChange={(hostId) => {
                  if (hostId === "saved") return;
                  generation.current++;
                  setLoadingDefaults(false);
                  const environment = {
                    type: "host",
                    hostId: hostId,
                    workspace:
                      project?.kind === "personal"
                        ? { type: "personal" }
                        : { type: "managed-worktree", baseBranch: { kind: "default" } },
                  };
                  onChange({ ...value, environment });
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
                        Fresh worktree ·{" "}
                        {machines.find((machine) => machine.id === hostId)?.name ??
                          "Saved project machine"}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {value.projectId
              ? "Saved checkout settings are preserved. Fresh worktrees create a separate checkout for each review."
              : "Choose a project first. Workspace, model, and permissions depend on it."}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-col gap-1">
              <p className="text-xs font-medium">Model &amp; reasoning</p>
              <ProviderModelPicker
                disabled={loadingDefaults || !value.projectId || !routing}
                routing={routing}
                value={{
                  providerId: value.providerId,
                  model: value.model,
                  reasoningLevel: reasoningSchema.catch("high").parse(value.reasoningLevel),
                  ...(typeof value.serviceTier === "string"
                    ? { serviceTier: value.serviceTier }
                    : {}),
                }}
                onChange={(next) =>
                  onChange({
                    ...value,
                    ...next,
                    serviceTier: next.serviceTier,
                    ...(next.providerId !== value.providerId
                      ? { sessionOptions: undefined, permissionMode: "auto" }
                      : {}),
                    executionInputSources: {
                      providerId: "explicit",
                      model: "explicit",
                      reasoningLevel: "explicit",
                      serviceTier: "explicit",
                      permissionMode: "explicit",
                    },
                  })
                }
              />
            </div>
            <div className="flex flex-col gap-1">
              <p className="text-xs font-medium">Permissions</p>
              <PermissionModePicker
                routing={routing}
                disabled={loadingDefaults || !value.projectId || !routing}
                providerId={value.providerId}
                value={permissionSchema.catch("auto").parse(value.permissionMode)}
                onChange={(permissionMode) =>
                  onChange({
                    ...value,
                    permissionMode,
                    executionInputSources: {
                      providerId: "explicit",
                      model: "explicit",
                      reasoningLevel: "explicit",
                      serviceTier: "explicit",
                      permissionMode: "explicit",
                    },
                  })
                }
              />
            </div>
          </div>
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
