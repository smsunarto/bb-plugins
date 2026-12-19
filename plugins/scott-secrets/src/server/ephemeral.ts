import { z } from "zod";
import {
  EPHEMERAL_SECRET_TTL_MS,
  type StoreEphemeralSecretsInput,
  type StoreEphemeralSecretsOutput,
  variableNameSchema,
} from "../shared/schema.ts";
import { cliError, threadHostSchema, type ServerContext } from "./shared.ts";

const hostListSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    status: z.string().optional(),
    lifecycle: z.object({ phase: z.string() }).optional(),
  }),
);

const environmentHostSchema = z.object({
  hostId: z.string().min(1).nullable().optional(),
});

const projectSourcesSchema = z.object({
  sources: z
    .array(
      z.object({
        hostId: z.string().min(1),
        isDefault: z.boolean().optional(),
      }),
    )
    .optional(),
});

type Machine = z.infer<typeof hostListSchema>[number];

function machineState(machine: Machine): string {
  const phase = machine.lifecycle?.phase ?? "active";
  return phase === "active" && machine.status === "disconnected" ? "disconnected" : phase;
}

function assertMachineAvailable(machine: Machine): Machine {
  const state = machineState(machine);
  if (state !== "active") {
    cliError(
      `Machine ${machine.name} (${machine.id}) is ${state}; it can store secrets once it is connected.`,
      "machine_unavailable",
    );
  }
  return machine;
}

async function resolveExplicitHost(ctx: ServerContext, hostIdOrName: string): Promise<Machine> {
  const machines = hostListSchema.parse(await ctx.bb.sdk.hosts.list({ includeCreating: true }));
  const byId = machines.find((machine) => machine.id === hostIdOrName);
  if (byId) return assertMachineAvailable(byId);
  const byName = machines.filter((machine) => machine.name === hostIdOrName);
  if (byName.length === 1 && byName[0]) return assertMachineAvailable(byName[0]);
  if (byName.length > 1) {
    cliError(
      `Machine name '${hostIdOrName}' is ambiguous. Matches: ${byName.map((m) => m.id).join(", ")}.`,
      "ambiguous_host",
    );
  }
  cliError(`Unknown machine: ${hostIdOrName}.`, "unknown_host");
}

async function resolveThreadHostId(
  ctx: ServerContext,
  threadId: string,
  explicitHostId: string | undefined,
): Promise<string | null> {
  const { host: threadHost } = threadHostSchema.parse(
    await ctx.bb.sdk.threads.get({ threadId, include: "host" }),
  );
  if (!threadHost?.id) return null;
  if (explicitHostId && explicitHostId !== threadHost.id) {
    const own = threadHost.name ? `${threadHost.name} (${threadHost.id})` : threadHost.id;
    cliError(`This thread runs on ${own}; secrets must be stored on that host.`, "host_mismatch");
  }
  return threadHost.id;
}

async function resolveProjectHostId(ctx: ServerContext, projectId: string): Promise<string | null> {
  const project = projectSourcesSchema.parse(await ctx.bb.sdk.projects.get({ projectId }));
  const defaultSource = project.sources?.find((source) => source.isDefault) ?? project.sources?.[0];
  return defaultSource?.hostId ?? null;
}

async function resolveTargetHostId(
  ctx: ServerContext,
  input: Pick<StoreEphemeralSecretsInput, "threadId" | "hostId" | "environmentId" | "projectId">,
): Promise<string> {
  if (input.threadId) {
    const threadHostId = await resolveThreadHostId(ctx, input.threadId, input.hostId);
    if (threadHostId) return threadHostId;
  }

  if (input.hostId) return (await resolveExplicitHost(ctx, input.hostId)).id;

  if (input.environmentId) {
    const env = environmentHostSchema.parse(
      await ctx.bb.sdk.environments.get({ environmentId: input.environmentId }),
    );
    if (env.hostId) return env.hostId;
  }

  if (input.projectId) {
    const projectHostId = await resolveProjectHostId(ctx, input.projectId);
    if (projectHostId) return projectHostId;
  }

  const machines = hostListSchema.parse(await ctx.bb.sdk.hosts.list());
  const active = machines.filter((machine) => machineState(machine) === "active");
  if (active.length === 1 && active[0]) return active[0].id;

  cliError(
    "No target machine is available to store ephemeral secrets. Select a connected host or open a thread with a live host.",
    "missing_host",
  );
}

/**
 * Validate variable names, resolve the owning checkout host, and store each
 * secret in a private 0600 ephemeral file on that host.
 *
 * Security invariant: never logs secret values and never includes secret values
 * in thrown errors or returned metadata.
 */
export async function storeEphemeralSecrets(
  ctx: ServerContext,
  input: StoreEphemeralSecretsInput,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<StoreEphemeralSecretsOutput> {
  const seenNames = new Set<string>();
  for (const secret of input.secrets) {
    const parsed = variableNameSchema.safeParse(secret.name);
    if (!parsed.success) {
      cliError(
        "Variable name must start with a letter or underscore and contain only letters, digits, and underscores.",
        "invalid_variable_name",
      );
    }
    if (seenNames.has(parsed.data)) {
      cliError(`Variable names must be unique (${parsed.data}).`, "duplicate_variable_name");
    }
    seenNames.add(parsed.data);
  }

  const hostId = await resolveTargetHostId(ctx, input);
  try {
    return await ctx.host.call(
      "storeEphemeralSecrets",
      {
        secrets: input.secrets,
        ttlMs: EPHEMERAL_SECRET_TTL_MS,
      },
      {
        hostId,
        timeoutMs: 15_000,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
    );
  } catch (error) {
    // Sanitize error messages so no unexpected host/transport failure can ever echo secret values.
    const rawValues = input.secrets.map((secret) => secret.value);
    const rawMessage = error instanceof Error ? error.message : String(error);
    const leaksSecret = rawValues.some((value) => value.length > 0 && rawMessage.includes(value));
    if (leaksSecret) {
      throw new Error("Could not store ephemeral secrets on the target host.", { cause: error });
    }
    throw error;
  }
}
