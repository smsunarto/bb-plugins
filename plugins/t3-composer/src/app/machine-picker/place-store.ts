import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import type { EnvironmentProvider, Host, Project } from "../../core/placement";
import { ResourceCache, type Resource } from "./resource-cache";

export type ProjectSummary = Awaited<ReturnType<PluginBrowserBbSdk["projects"]["list"]>>[number];

export interface Places {
  projects: readonly ProjectSummary[];
  hosts: readonly Host[];
}

/** Each list is undefined while it is not current. */
export type PlaceLists = { [List in keyof Places]: Places[List] | undefined };

export interface MachineData {
  hosts: Resource<readonly Host[]>;
  /** The project's environment catalog, with each provider's availability per machine. */
  providers: Resource<readonly EnvironmentProvider[]>;
  project: Resource<Project>;
}

/** How long the lists stay watched after the last composer goes, so a thread switch reads nothing. */
const WATCH_GRACE_MS = 30_000;
const PROJECT_CHANGES = new Set(["project-created", "project-deleted", "project-updated"]);
const HOST_CHANGES = new Set(["host-connected", "host-disconnected"]);
const providersKey = (projectId: string) => `providers:${projectId}`;
const projectKey = (projectId: string) => `project:${projectId}`;

/**
 * Subscribes to one of BB's change events. A feed that cannot be subscribed to leaves the lists
 * refreshing on mount and window focus only, and never stops a composer from mounting.
 */
export function listen(subscribe: () => () => void): () => void {
  try {
    return subscribe();
  } catch {
    return () => {};
  }
}

/**
 * The projects and machines a new thread can run on, for the machine sheet, the presets and the
 * `#` keywords. App-wide, so each opens on what the last one loaded. The lists are read before any
 * `#` is typed and kept current by BB's change events while a composer holds them, and shortly
 * after.
 */
export class PlaceStore {
  readonly #cache = new ResourceCache();
  #holders = 0;
  #stopWatching: (() => void) | null = null;
  #grace: ReturnType<typeof setTimeout> | undefined;
  /** Called with each refresh that BB's events, a reconnect or focus start, while held. */
  readonly #followers = new Set<() => void>();

  readonly subscribe = this.#cache.subscribe;
  readonly version = this.#cache.version;

  /** The project and machine lists as they stand now. */
  current(): PlaceLists {
    const list = <T>(key: string) =>
      this.#stopWatching && this.#cache.isCurrent(key) ? this.#cache.get<T>(key).value : undefined;
    return { projects: list("projects"), hosts: list("hosts") };
  }

  /** The lists if both are current, or were read once and are `enough`. */
  onHand(enough: (places: Places) => boolean): Places | null {
    const { projects, hosts } = this.#lists();
    if (!projects.value || !hosts.value) return null;
    const places = { projects: projects.value, hosts: hosts.value };
    const current = this.current();
    return (current.projects && current.hosts) || enough(places) ? places : null;
  }

  /** The list that could not be read with none on hand, or with one on hand too if `current` is needed. */
  failed(current: boolean): "projects" | "machines" | null {
    const { projects, hosts } = this.#lists();
    if (projects.loading || hosts.loading) return null;
    const isLost = (list: Resource<unknown>) => list.error && (current || !list.value);
    return isLost(projects) ? "projects" : isLost(hosts) ? "machines" : null;
  }

  /** Reads the lists that are not current, or joins the reads under way. Rejects with why one failed. */
  async read(sdk: PluginBrowserBbSdk): Promise<Places> {
    const current = this.current();
    const before = this.#lists();
    if (!current.projects && !before.projects.loading) this.#refresh(sdk, "projects");
    if (!current.hosts && !before.hosts.loading) this.#refresh(sdk, "hosts");
    await new Promise<void>((resolve) => {
      const settle = () => {
        const { projects, hosts } = this.#lists();
        if (projects.loading || hosts.loading) return;
        stop();
        resolve();
      };
      const stop = this.subscribe(settle);
      settle();
    });
    const { projects, hosts } = this.#lists();
    const error = projects.error ?? hosts.error;
    if (error) throw new Error(error);
    return { projects: projects.value!, hosts: hosts.value! };
  }

  /** What the machine sheet lists for a project, as last read. */
  machineData(projectId: string | undefined): MachineData {
    return {
      hosts: this.#cache.get("hosts"),
      providers: this.#cache.get(providersKey(projectId ?? "")),
      project: this.#cache.get(projectKey(projectId ?? "")),
    };
  }

  /** Reads all three again; a read already running is shared. */
  refreshMachineData(sdk: PluginBrowserBbSdk, projectId: string): void {
    this.#refresh(sdk, "hosts");
    this.refreshProviders(sdk, projectId);
    this.#cache.refresh(projectKey(projectId), (signal) => sdk.projects.get({ projectId, signal }));
  }

  refreshProviders(sdk: PluginBrowserBbSdk, projectId: string): void {
    this.#cache.refresh(providersKey(projectId), (signal) =>
      sdk.environments.listProviders({ projectId, signal }),
    );
  }

  /** Watches the lists for as long as the returned release is held. */
  hold(sdk: PluginBrowserBbSdk, follower: () => void): () => void {
    this.#holders += 1;
    this.#followers.add(follower);
    clearTimeout(this.#grace);
    this.#stopWatching ??= this.#watch(sdk);
    return () => {
      this.#followers.delete(follower);
      this.#holders -= 1;
      if (this.#holders > 0) return;
      this.#grace = setTimeout(() => {
        this.#stopWatching?.();
        this.#stopWatching = null;
      }, WATCH_GRACE_MS);
    };
  }

  #lists() {
    return {
      projects: this.#cache.get<Places["projects"]>("projects"),
      hosts: this.#cache.get<Places["hosts"]>("hosts"),
    };
  }

  #refresh(sdk: PluginBrowserBbSdk, list: keyof Places) {
    this.#cache.refresh<unknown>(list, (signal) => sdk[list].list({ signal }));
  }

  #watch(sdk: PluginBrowserBbSdk): () => void {
    // A list is out of date once told so: no positive match against it until its new read lands.
    const reread = (list: keyof Places) => {
      this.#cache.invalidate(list);
      this.#refresh(sdk, list);
    };
    const rereadAll = () => {
      reread("projects");
      reread("hosts");
      // The stars are one query, so one composer's refresh serves every composer.
      this.#followers.values().next().value?.();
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
    // Nothing listened before this, so a change may have been missed.
    reread("projects");
    reread("hosts");
    return () => {
      stopProjects();
      stopHosts();
      stopConnection();
      window.removeEventListener("focus", rereadAll);
    };
  }
}
