import {
  experimental_machineIconName as machineIconName,
  experimental_useEnvironment as useEnvironment,
  experimental_useSidebarThreads as useSidebarThreads,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useState } from "react";

/** Where the thread's work lives: its own environment, or one it works in. */
export interface Checkout {
  environmentId: string;
  path: string | null;
  isWorktree: boolean | null;
  /** The thread runs in no environment and works in this one. */
  linked: boolean;
}

export interface Machine {
  name: string;
  icon: string;
}

interface Workplace {
  /** Null while `loading`, and for a thread that has none. */
  checkout: Checkout | null;
  /** Undefined until it is known which machine it is, null when there is none. */
  machine: Machine | null | undefined;
  /** Whether a checkout may still turn up. */
  loading: boolean;
}

/** bb's icon for a machine it knows nothing about, as its own rows draw it. */
export const unknownMachineIcon = () => machineIconName({ kind: null, os: null });

type LinkedEnvironment = NonNullable<ReturnType<typeof useEnvironment>["environment"]>;

/**
 * The machine a linked checkout runs on: its name once bb's machine list has it,
 * else its id, which the checkout always carries.
 */
function machineOf(environment: LinkedEnvironment | null): Machine | null {
  if (!environment) return null;
  const host = environment.host;
  return host
    ? { name: host.name, icon: host.icon }
    : { name: environment.hostId, icon: unknownMachineIcon() };
}

type EnvironmentState = ReturnType<typeof useEnvironment>;
type EnvironmentStates = ReadonlyMap<string, EnvironmentState>;

const NO_IDS: readonly string[] = [];

/** Reads one linked environment for the selection below; draws nothing. */
function EnvironmentProbe({
  id,
  report,
}: {
  id: string;
  report(id: string, state: EnvironmentState | null): void;
}) {
  const state = useEnvironment(id);
  // Hooks cannot read a list of environments, so each probe reports its read up
  // to one flat selection. Before paint, so a cached checkout shows at once.
  // react-doctor-disable-next-line react-doctor/no-prop-callback-in-effect
  useLayoutEffect(() => report(id, state), [id, state, report]);
  // An unlinked environment's last read must not choose a checkout if it is linked again.
  // react-doctor-disable-next-line react-doctor/no-prop-callback-in-effect
  useLayoutEffect(() => () => report(id, null), [id, report]);
  return null;
}

/**
 * The environments a thread with none of its own works in (a bb harness thread
 * on the bb server), read side by side so one slow read holds up no other.
 */
function useLinkedEnvironments(thread: PluginSidebarThread | null) {
  const ids = thread && !thread.environment?.id ? thread.experimental_workEnvironmentIds : NO_IDS;
  const [states, setStates] = useState<EnvironmentStates>(() => new Map());
  const report = useCallback((id: string, state: EnvironmentState | null) => {
    setStates((previous) => {
      const known = previous.get(id);
      if (state === null) {
        if (!known) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      }
      if (known?.status === state.status && known.environment === state.environment)
        return previous;
      // A snapshot: what this probe last reported, not a live view of the read.
      return new Map(previous).set(id, {
        status: state.status,
        environment: state.environment,
      } as EnvironmentState);
    });
  }, []);
  // Every linked environment at once: a chain of reads, each waiting on the one
  // before, exceeds React's update depth with many links.
  const probes = ids.map((id) => <EnvironmentProbe key={id} id={id} report={report} />);
  return { ids, states, probes };
}

// workaround:kitchen-sink/machines-loading
// workaround:kitchen-sink/machines-loading begin
/**
 * Whether bb's machine list is still on its way. bb lists threads without it:
 * until it arrives a machine is named by its id and a linked checkout reads as
 * offline. bb does not say whether its own read failed, so this asks as well,
 * and stops waiting once either has answered.
 */
function useMachinesLoading(unnamed: boolean): boolean {
  const sdk = useSdk();
  const machines = useQuery({
    queryKey: ["machines"],
    // Only whether it answered matters, so a failure counts and once is enough.
    queryFn: async () => {
      try {
        await sdk.hosts.list();
        return true;
      } catch {
        return false;
      }
    },
    enabled: unnamed,
    staleTime: Infinity,
  });
  return unnamed && machines.isPending;
}
// workaround:kitchen-sink/machines-loading end

function linkedCheckout(environment: LinkedEnvironment): Checkout {
  return {
    environmentId: environment.id,
    path: environment.path,
    isWorktree: environment.isWorktree,
    linked: true,
  };
}

/**
 * The thread's checkout and machine. A thread with none of its own uses the
 * first linked environment bb can use now, in bb's order of preference, as bb's
 * own terminal does; one confirmed usable is offered while earlier ones load.
 */
function selectWorkplace(
  thread: PluginSidebarThread,
  states: readonly EnvironmentState[],
  machinesLoading: boolean,
): Workplace {
  const { host, environment: own } = thread;
  const named = host ? { name: host.name, icon: host.experimental_icon } : null;
  const planned = machinesLoading && host?.name === host?.id ? undefined : named;
  if (own?.id) {
    const checkout = {
      environmentId: own.id,
      path: own.path,
      isWorktree: own.isWorktree,
      linked: false,
    };
    return { checkout, machine: planned, loading: false };
  }
  const environments = states.map((state) => state.environment);
  const usable = environments.find((environment) => environment?.unavailableLabel === null);
  if (usable) {
    return {
      checkout: linkedCheckout(usable),
      machine: host ? planned : machineOf(usable),
      loading: false,
    };
  }
  const loading = states.some(
    ({ status, environment }) =>
      status === "loading" || (machinesLoading && environment?.host === null),
  );
  const first = environments.map(machineOf).find((machine) => machine !== null) ?? null;
  return { checkout: null, machine: host ? planned : loading ? undefined : first, loading };
}

const READING = { status: "loading", environment: null } as EnvironmentState;

/** Where a thread's work lives, for every row that needs it. Render `probes` beside them. */
export function useWorkplace(threadId: string) {
  const sidebar = useSidebarThreads();
  const thread = sidebar.threads.find((candidate) => candidate.id === threadId) ?? null;
  const linked = useLinkedEnvironments(thread);
  const states = linked.ids.map((id) => linked.states.get(id) ?? READING);
  // workaround:kitchen-sink/machines-loading begin
  const machinesLoading = useMachinesLoading(
    !sidebar.experimental_hosts?.length &&
      ((thread?.host != null && thread.host.name === thread.host.id) ||
        states.some(({ environment }) => environment?.host === null)),
  );
  // workaround:kitchen-sink/machines-loading end
  const place: Workplace = thread
    ? selectWorkplace(thread, states, machinesLoading)
    : { checkout: null, machine: undefined, loading: sidebar.status === "loading" };
  return { ...place, thread, projects: sidebar.projects, probes: linked.probes };
}
