import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { ComposerSelection, NewThreadComposerProps } from "@get-bb/plugin-sdk/app";
import type { noteEdit as NoteEdit } from "../src/composer-settings/useSettingKeywords";
import type { EnvironmentProvider, Host, Project } from "../src/machine-picker/machine-options";

/**
 * A stand-in for bb 0.52's new-thread composer that loses picks the way bb does
 * (`NewThreadComposer.tsx`, `useThreadCreationOptions.ts`, `selection-state.ts`):
 *
 * - `setSelection` calls run one after another, each project, environment, provider, model,
 *   effort, speed, then permission, and each waits for the provider's models to load;
 * - a model or effort is skipped when its provider did not land, and an unknown model becomes
 *   the machine's default; an effort, speed or mode the model lacks is skipped too;
 * - a new project is refused while an attachment uploads;
 * - while models load, bb shows Full Access and no model;
 * - in a popup, a new project resets every picker to the `default*` props, else to the
 *   project's own defaults; bb's page keeps its execution picks and a machine per project.
 */
export const personal = "proj_personal";
type Place = { host: string; provider: string };

export function bbWorld() {
  const hosts = [
    { id: "host_pc", name: "Dev PC", status: "connected", type: "persistent" },
    { id: "host_mac", name: "Dev Mac", status: "connected", type: "persistent" },
  ] as unknown as Host[];
  const project = (id: string, name: string, on: string[], kind = "standard") =>
    ({
      id,
      name,
      kind,
      gitRemoteUrl: null,
      sources: on.map((hostId) => ({ hostId })),
    }) as unknown as Project;
  const provider = (id: string, needs: object) =>
    ({
      id,
      displayName: id,
      machineProviderId: null,
      machineAvailability: {},
      requires: {
        gitCheckout: false,
        gitRemote: false,
        projectCheckout: false,
        projectless: false,
        ...needs,
      },
    }) as unknown as EnvironmentProvider;
  return {
    hosts,
    projects: [
      project("proj_code", "bb-plugins", ["host_pc", "host_mac"]),
      project("proj_dotfiles", "dotfiles", ["host_pc"]),
      project("proj_mac", "solo", ["host_mac"]),
      project(personal, "Personal", [], "personal"),
    ],
    providers: [
      provider("project-checkout", { projectCheckout: true }),
      provider("git-worktree", { gitCheckout: true }),
      provider("personal-workspace", { projectless: true }),
    ],
    /** Each provider's models on a machine, the default first. */
    models: (_host: string, provider: string) =>
      provider === "codex" ? ["astra", "sol"] : ["opus", "sonnet"],
    /** What each project's last thread ran, which bb starts from. */
    defaults: { [personal]: { providerId: "codex", model: "astra" } } as Record<
      string,
      { providerId: string; model: string }
    >,
    /** An effort, speed or permission mode a model does not offer. */
    lacks: (_model: string | undefined, _value: unknown) => false,
    uploading: false,
    /** Holds a provider's models back until released. */
    loading: new Set<string>(),
  };
}
export type World = ReturnType<typeof bbWorld>;

export function worldSdk(world: World) {
  return {
    hosts: { list: async () => world.hosts },
    environments: { listProviders: async () => world.providers },
    projects: {
      get: async ({ projectId }: { projectId: string }) =>
        world.projects.find(({ id }) => id === projectId),
    },
    providers: {
      models: async ({ hostId, providerId }: { hostId: string; providerId: string }) => ({
        models: world.models(hostId, providerId).map((model) => ({ model })),
        selectedOnlyModels: [],
        modelLoadError: null,
      }),
    },
  };
}

/** The plugin's editor, as far as it reports what the user typed. A test connects it. */
export const editor = {
  noteEdit(..._edit: Parameters<typeof NoteEdit>) {},
};

const STEPS = [
  "projectId",
  "environment",
  "providerId",
  "model",
  "reasoningLevel",
  "serviceTier",
  "permissionMode",
] as const;

const envOf = ({ host, provider }: Place): ComposerSelection["environment"] => ({
  type: "provider",
  environmentProviderId: provider,
  inputs: null,
  machine: { type: "existing", hostId: host },
});

/** One bb composer, apart from React. `page` keeps picks across projects, as bb's page does. */
export class BbComposer {
  readonly scope = { kind: "new-thread" };
  readonly calls: ComposerSelection[] = [];
  text = "";
  private listeners = new Set<() => void>();
  private loadingWaiters = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  pending = 0;
  private submitted = new Set<() => void>();
  private project: string;
  private place: Place | null = null;
  private machines: Record<string, Place> = {};
  private execution: ComposerSelection;
  private view!: ComposerSelection;

  constructor(
    readonly key: string,
    private world: World,
    private seed: ComposerSelection,
    private page = false,
  ) {
    this.project = seed.projectId ?? personal;
    this.execution = this.initial();
    this.place = this.placeIn(seed);
    this.publish();
  }

  private offered(place: Place | null) {
    if (!place) return false;
    const project = this.world.projects.find(({ id }) => id === this.project);
    const alone = project?.kind === "personal";
    return alone
      ? place.provider === "personal-workspace"
      : place.provider !== "personal-workspace" &&
          Boolean(project?.sources.some(({ hostId }) => hostId === place.host));
  }
  private placeIn({ environment }: ComposerSelection): Place | null {
    return environment?.type === "provider" && environment.machine?.type === "existing"
      ? { host: environment.machine.hostId, provider: environment.environmentProviderId }
      : null;
  }
  private initial(): ComposerSelection {
    const own = this.world.defaults[this.project] ?? { providerId: "claude-code", model: "opus" };
    const providerId = this.seed.providerId ?? own.providerId;
    return {
      providerId,
      model: this.seed.model ?? (providerId === own.providerId ? own.model : undefined),
      reasoningLevel: this.seed.reasoningLevel ?? "medium",
      permissionMode: this.seed.permissionMode ?? "auto",
      serviceTier: this.seed.serviceTier,
    };
  }
  private get where(): Place {
    if (this.place && this.offered(this.place)) return this.place;
    const provider = this.project === personal ? "personal-workspace" : "project-checkout";
    const pc = { host: "host_pc", provider };
    return this.offered(pc) ? pc : { host: "host_mac", provider };
  }
  private publish() {
    const { providerId = "", model, permissionMode, ...rest } = this.execution;
    const settled = !this.world.loading.has(providerId);
    const models = this.world.models(this.where.host, providerId);
    this.view = {
      projectId: this.project,
      environment: envOf(this.where),
      ...rest,
      providerId,
      model: settled ? (models.includes(model ?? "") ? model : models[0]) : undefined,
      permissionMode: settled ? permissionMode : "full",
    };
    for (const listener of this.listeners) listener();
  }

  get selection() {
    return this.view;
  }
  get draft() {
    return { text: this.text, mentions: [], attachments: [] };
  }
  get isEmpty() {
    return !this.text;
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  onSubmitted = (listener: () => void) => {
    this.submitted.add(listener);
    return () => void this.submitted.delete(listener);
  };
  send() {
    this.text = "";
    for (const listener of this.submitted) listener();
    this.publish();
  }
  /** The user's typing, which the editor reports, against text that code puts in. */
  type(text: string) {
    const start = text.startsWith(this.text) ? this.text.length : 0;
    editor.noteEdit(this.key, this.text, text, { text: text.slice(start), start: () => start });
    this.put(text);
  }
  private put(text: string) {
    this.text = text;
    this.publish();
  }
  replace = (next: { text: string } | ((draft: { text: string }) => { text: string })) => {
    this.put((typeof next === "function" ? next(this.draft) : next).text);
  };
  focus = () => {};

  /** New `default*` props reset an embedded composer. */
  reseed(seed: ComposerSelection) {
    if (JSON.stringify(seed) === JSON.stringify(this.seed)) return;
    this.seed = seed;
    this.reset();
    this.publish();
  }
  private reset() {
    this.execution = this.initial();
    this.place = this.placeIn(this.seed);
  }

  /** A pick in bb's own menu, which commits inside its click. */
  pick({ projectId, environment, ...execution }: ComposerSelection) {
    if (projectId && projectId !== this.project) {
      if (this.place) this.machines[this.project] = this.where;
      this.project = projectId;
      if (this.page) this.place = this.machines[projectId] ?? null;
      else this.reset();
    }
    if (environment) this.place = this.placeIn({ environment });
    Object.assign(this.execution, execution);
    this.publish();
  }

  release(provider: string) {
    this.world.loading.delete(provider);
    this.publish();
    for (const wake of this.loadingWaiters) wake();
  }
  private async settled() {
    while (this.world.loading.has(this.execution.providerId ?? ""))
      // oxlint-disable-next-line no-await-in-loop -- waits for a test to release the models.
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.loadingWaiters.delete(wake);
          resolve();
        };
        this.loadingWaiters.add(wake);
      });
  }
  private async apply(change: ComposerSelection) {
    if (Object.keys(change).length) this.calls.push(change);
    for (const key of STEPS) {
      if (change[key] === undefined) continue;
      const placed = key === "projectId" || key === "environment";
      if (placed && this.world.uploading) continue;
      if (this.world.lacks(this.view.model, change[key])) continue;
      // oxlint-disable-next-line no-await-in-loop -- bb applies and commits one step at a time.
      if (!placed) await this.settled();
      if (key !== "providerId") this.pick({ [key]: change[key] });
      else if (change.providerId !== this.execution.providerId)
        this.pick({ providerId: change.providerId, model: undefined });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await this.settled();
    return this.view;
  }
  setSelection = (change: ComposerSelection) => {
    this.pending++;
    const run = this.queue
      .then(() => this.apply(change))
      .finally(() => {
        this.pending--;
      });
    this.queue = run.catch(() => {});
    return run;
  };
}

export const BbHandle = createContext<BbComposer | null>(null);
export function useBbComposer() {
  const composer = useContext(BbHandle);
  if (!composer) throw new Error("No bb composer above");
  useSyncExternalStore(composer.subscribe, () => composer.selection);
  return composer;
}

const drafts = new Map<string, string>();
/** bb's embedded composer around the plugin's renderer; `onMount` hands a test the composer. */
export function EmbeddedComposer(
  props: NewThreadComposerProps & {
    world: World;
    onMount(composer: BbComposer): void;
    children: ReactNode;
  },
) {
  const seed: ComposerSelection = {
    projectId: props.defaultProjectId,
    environment: props.defaultEnvironment,
    providerId: props.defaultProviderId,
    model: props.defaultModel,
    reasoningLevel: props.defaultReasoningLevel,
    permissionMode: props.defaultPermissionMode,
    serviceTier: props.defaultServiceTier,
  };
  const key = props.draftKey ?? "";
  const [composer] = useState(() => {
    const made = new BbComposer(key, props.world, seed);
    made.text = drafts.get(key) ?? "";
    made.subscribe(() => drafts.set(key, made.text));
    props.onMount(made);
    return made;
  });
  useLayoutEffect(() => composer.reseed(seed));
  // bb puts it in after its composer has mounted.
  const { initialPrompt } = props;
  useEffect(() => {
    if (typeof initialPrompt === "string") composer.replace({ text: initialPrompt });
  }, [composer, initialPrompt]);
  return <BbHandle.Provider value={composer}>{props.children}</BbHandle.Provider>;
}
