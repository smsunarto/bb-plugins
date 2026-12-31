import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { useSdk, type PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { EnvironmentProvider, Host, Project } from "../../core/placement";

/** One read: the last good value stays on screen through a refresh or a failed one. */
export interface Resource<T> {
  value: T | undefined;
  loading: boolean;
  error: string | null;
  /** The key's epoch when the read behind the last good value started; see `invalidate`. */
  epoch?: number;
}

export interface MachineData {
  hosts: Resource<readonly Host[]>;
  /** The project's environment catalog, with each provider's availability per machine. */
  providers: Resource<readonly EnvironmentProvider[]>;
  project: Resource<Project>;
}

export type ProjectSummary = Awaited<ReturnType<PluginBrowserBbSdk["projects"]["list"]>>[number];

const DEADLINE_MS = 10_000;
/** How long the lists stay watched after the last composer goes, so a thread switch reads nothing. */
const WATCH_GRACE_MS = 30_000;
const EMPTY: Resource<never> = { value: undefined, loading: false, error: null };

/** App-wide, so every composer and the machine sheet open on what the last one loaded. */
const cache = new Map<string, Resource<unknown>>();
/** Keys asked for again while their read ran; each gets one more read once it settles. */
const again = new Map<string, (signal: AbortSignal) => Promise<unknown>>();
/** Per key, how many times BB has said it may have changed; see `invalidate`. */
const epochs = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;

function epochOf(key: string) {
  return epochs.get(key) ?? 0;
}

/**
 * Marks `key`'s cached value as possibly out of date: it stays on show, but only a read that
 * starts after this and succeeds makes it current again for matching.
 */
function invalidate(key: string) {
  epochs.set(key, epochOf(key) + 1);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function set(key: string, resource: Resource<unknown>) {
  cache.set(key, resource);
  version += 1;
  for (const listener of listeners) listener();
}

function failure(reason: unknown) {
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return "BB took too long to answer.";
  }
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Re-reads `key`, keeping its last value meanwhile. A call while a read runs is not lost: one
 * more read follows it, so a change announced mid-read is seen, and at most two are ever queued.
 */
function refresh<T>(key: string, read: (signal: AbortSignal) => Promise<T>) {
  const current = cache.get(key) ?? EMPTY;
  if (current.loading) {
    again.set(key, read);
    return;
  }
  set(key, { ...current, loading: true });
  const readIn = epochOf(key);
  // A read that throws before it returns a promise fails like one that rejects.
  void Promise.resolve()
    .then(() => read(AbortSignal.timeout(DEADLINE_MS)))
    .then(
      (value) => set(key, { value, loading: false, error: null, epoch: readIn }),
      (reason: unknown) =>
        set(key, {
          value: current.value,
          loading: false,
          error: failure(reason),
          epoch: undefined,
        }),
    )
    .then(() => {
      const next = again.get(key);
      again.delete(key);
      if (next) refresh(key, next);
      return undefined;
    });
}

function reads(sdk: PluginBrowserBbSdk, projectId: string) {
  return {
    hosts: () => refreshHosts(sdk),
    providers: () =>
      refresh(`providers:${projectId}`, (signal) =>
        sdk.environments.listProviders({ projectId, signal }),
      ),
    project: () =>
      refresh(`project:${projectId}`, (signal) => sdk.projects.get({ projectId, signal })),
  };
}

function refreshHosts(sdk: PluginBrowserBbSdk) {
  refresh("hosts", (signal) => sdk.hosts.list({ signal }));
}

function refreshProjects(sdk: PluginBrowserBbSdk) {
  refresh("projects", (signal) => sdk.projects.list({ signal }));
}

/**
 * The machines, environments and project the machine sheet lists. Shows what is cached at
 * once and refreshes all three each time the sheet opens, so a machine that came online since
 * shows up without a reload. Three reads, none per machine. bb checks each environment on each
 * machine in the background and says when an answer changed, which reads the catalog again.
 */
export function useMachineData(projectId: string | undefined, open: boolean): MachineData {
  const sdk = useSdk();
  useSyncExternalStore(subscribe, () => version);

  const load = useEffectEvent((id: string) => {
    retryMachineData(sdk, id);
    return listen(() =>
      sdk.subscribe({
        event: "system:changed",
        callback: ({ changes }) => {
          if (changes.includes("environment-availability-changed")) reads(sdk, id).providers();
        },
      }),
    );
  });
  useEffect(() => (open && projectId ? load(projectId) : undefined), [open, projectId]);

  return {
    hosts: (cache.get("hosts") ?? EMPTY) as Resource<readonly Host[]>,
    providers: (cache.get(`providers:${projectId}`) ?? EMPTY) as Resource<
      readonly EnvironmentProvider[]
    >,
    project: (cache.get(`project:${projectId}`) ?? EMPTY) as Resource<Project>,
  };
}

/** Reads all three again; a read already running is shared. */
export function retryMachineData(sdk: PluginBrowserBbSdk, projectId: string) {
  const read = reads(sdk, projectId);
  read.hosts();
  read.providers();
  read.project();
}

// The project and machine lists `#` keywords match against, read before any `#` is typed and
// kept current by BB's change events while a composer is mounted, and shortly after.

let watchers = 0;
let stopWatching: (() => void) | null = null;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
/** Called with each refresh that BB's events, a reconnect or focus start, while held. */
const followers = new Set<() => void>();

const PROJECT_CHANGES = new Set(["project-created", "project-deleted", "project-updated"]);
const HOST_CHANGES = new Set(["host-connected", "host-disconnected"]);

/**
 * Subscribes to one of BB's change events. A feed that cannot be subscribed to leaves the lists
 * refreshing on mount and window focus only, and never stops a composer from mounting.
 */
function listen(subscribe: () => () => void): () => void {
  try {
    return subscribe();
  } catch {
    return () => {};
  }
}

function startWatching(sdk: PluginBrowserBbSdk) {
  // A list is out of date once told so: no positive match against it until its new read lands.
  const reread = (key: "projects" | "hosts") => {
    invalidate(key);
    if (key === "projects") refreshProjects(sdk);
    else refreshHosts(sdk);
  };
  const rereadAll = () => {
    reread("projects");
    reread("hosts");
    // The stars are one query, so one composer's refresh serves every composer.
    followers.values().next().value?.();
  };
  const stopProjects = listen(() =>
    sdk.subscribe({
      event: "project:changed",
      callback: (event) => {
        if (event.changes.some((change) => PROJECT_CHANGES.has(change))) reread("projects");
      },
    }),
  );
  const stopHosts = listen(() =>
    sdk.subscribe({
      event: "host:changed",
      callback: (event) => {
        if (event.changes.some((change) => HOST_CHANGES.has(change))) reread("hosts");
      },
    }),
  );
  // BB replays its last connection state to a new listener, so only a drop seen here counts.
  let dropped = false;
  const stopConnection = listen(() =>
    sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state !== "connected") {
          dropped = true;
          return;
        }
        if (!dropped) return;
        dropped = false;
        // A change may have been missed while disconnected.
        rereadAll();
      },
    }),
  );
  // A check when the window comes back, for changes made while it slept or was elsewhere.
  window.addEventListener("focus", rereadAll);
  stopWatching = () => {
    stopProjects();
    stopHosts();
    stopConnection();
    window.removeEventListener("focus", rereadAll);
    stopWatching = null;
  };
  // Nothing listened before this, so a change may have been missed.
  reread("projects");
  reread("hosts");
}

/** Watches the lists for as long as the returned release is held. */
function holdPlaces(sdk: PluginBrowserBbSdk, follower: () => void) {
  watchers += 1;
  followers.add(follower);
  clearTimeout(graceTimer);
  if (!stopWatching) startWatching(sdk);
  return () => {
    followers.delete(follower);
    watchers -= 1;
    if (watchers > 0) return;
    graceTimer = setTimeout(() => stopWatching?.(), WATCH_GRACE_MS);
  };
}

/** A list to match against: undefined unless its last read succeeded and nothing has said since that it changed. */
function currentList<T>(key: string): T | undefined {
  const resource = cache.get(key);
  if (!stopWatching || !resource || resource.error !== null) return undefined;
  if (resource.epoch !== epochOf(key)) return undefined;
  return resource.value as T | undefined;
}

const ignoreChanges = () => () => {};

/** The list that could not be read with none on hand, or with one on hand too if `current` is needed. */
export function usePlacesFailed(current: boolean): "projects" | "machines" | null {
  return useSyncExternalStore(subscribe, () => {
    const [projects, hosts] = lists();
    if (projects.loading || hosts.loading) return null;
    const failed = (list: Resource<unknown>) => list.error && (current || !list.value);
    return failed(projects) ? "projects" : failed(hosts) ? "machines" : null;
  });
}

const lists = () => [cache.get("projects") ?? EMPTY, cache.get("hosts") ?? EMPTY] as const;

/** The project and machine lists if both are current, or were read once and are `enough`. */
export function placesOnHand(enough: (places: Places) => boolean): Places | null {
  const [projects, hosts] = lists().map((list) => list.value);
  if (!projects || !hosts) return null;
  const places = { projects, hosts } as Places;
  const current = currentPlaces();
  return (current.projects && current.hosts) || enough(places) ? places : null;
}

/** Reads the lists that are not current, or joins the reads under way. Rejects with why one failed. */
export async function readPlaces(sdk: PluginBrowserBbSdk): Promise<Places> {
  const current = currentPlaces();
  const [projects, hosts] = lists();
  if (!current.projects && !projects.loading) refreshProjects(sdk);
  if (!current.hosts && !hosts.loading) refreshHosts(sdk);
  await new Promise<void>((resolve) => {
    const settled = () => {
      if (lists().some((list) => list.loading)) return;
      stop();
      resolve();
    };
    const stop = subscribe(settled);
    settled();
  });
  const [readProjects, readHosts] = lists();
  const error = readProjects.error ?? readHosts.error;
  if (error) throw new Error(error);
  return { projects: readProjects.value, hosts: readHosts.value } as Places;
}

/** Subscribe without starting another read. The embedded composer holds the lists. */
export function useCurrentPlaces(listen = true) {
  useSyncExternalStore(listen ? subscribe : ignoreChanges, () => (listen ? version : 0));
  return currentPlaces();
}

export interface Places {
  projects: readonly ProjectSummary[];
  hosts: readonly Host[];
}

export interface PlaceLists {
  projects: readonly ProjectSummary[] | undefined;
  hosts: readonly Host[] | undefined;
}

/** The project and machine lists as they stand now, each undefined while it is not current. */
export function currentPlaces(): PlaceLists {
  return {
    projects: currentList<readonly ProjectSummary[]>("projects"),
    hosts: currentList<readonly Host[]>("hosts"),
  };
}

/**
 * Reads the project and machine lists when the composer mounts and keeps them current through
 * BB's project and host events, a reconnect and window focus; `onRefresh` runs with each of
 * those refreshes. Renders nothing again when the lists change: `currentPlaces` reads them.
 */
export function useHeldPlaces(onRefresh: () => void) {
  const sdk = useSdk();
  const follow = useEffectEvent(onRefresh);
  const hold = useEffectEvent(() => holdPlaces(sdk, () => follow()));
  useEffect(() => hold(), []);
}

/** For tests: forget every list read and stop watching, as on a fresh page. */
export function resetMachineDataForTest() {
  clearTimeout(graceTimer);
  stopWatching?.();
  watchers = 0;
  followers.clear();
  cache.clear();
  again.clear();
  epochs.clear();
  version += 1;
}
