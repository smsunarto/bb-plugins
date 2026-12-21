import { rememberModel } from "../new-thread/model";
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { type ComposerSelection, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { usePickerComposer } from "../composer-handle";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { isAnchorInteractive } from "@bb-plugins/ui/overlay-anchor";
import { applySelection } from "../composer-settings/apply-selection";
import {
  CancelPageEffort,
  type EffortRequest,
  rememberEffort,
  requestEffort,
  usePopupEffort,
} from "../new-thread/effort";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import {
  listedModelName,
  findCatalogModel,
  useModelCatalog,
  type CatalogProvider,
  type ProviderCatalog,
  type CatalogModel,
  type ModelCatalog,
} from "./catalog";
import { modelLabel } from "./model-label";
import { ModelPicker } from "./ModelPicker";
import { TraitsPicker } from "./TraitsPicker";
import {
  currentPlatform,
  cycleValue,
  matchModelShortcut,
  modelShortcutBindings,
  useKeybindings,
} from "./model-shortcuts";
import { buildTraits } from "./traits";
import { useFanoutPickerBinding } from "../multi-model-fanout/useFanoutPickerBinding";
import "./model-picker.css";

/**
 * Whether `setSelection` can change this composer's pickers. Queued-message and
 * sent-message editors report a selection but show it read-only; BB marks a
 * sent-message editor only through its per-session key.
 */
export function hasEditablePickers(composer: PluginComposerApi) {
  return (
    composer.selection !== null &&
    composer.scope.kind !== "queued-message" &&
    !composer.key.startsWith("sent-message:")
  );
}

/** Matches core's `SessionOptionsMenu` (`splitSessionOptionsByPlacement`): mode options live in the footer. */
const SESSION_OPTION_MODE_CATEGORY = "mode";

/**
 * Whether the model has a picker-hosted agent option only BB's picker can set: a list option
 * whose category is not `"mode"`. BB renders `"mode"` options (such as ACP's Mode) in its footer
 * "Agent options" menu rather than its model picker, so they stay usable there without handing
 * the model selector back to BB. An on/off option, such as Codex's Daybreak, keeps BB's value
 * (off unless turned on there), so it need not cost the composer these pickers either.
 */
function needsBbPicker(model: CatalogModel) {
  return (
    model.sessionOptions?.some(
      (option) => option.type === "select" && option.category !== SESSION_OPTION_MODE_CATEGORY,
    ) ?? false
  );
}

/**
 * T3 Code's model and traits pickers over BB's composer selection. Picks go
 * through `setSelection`, the same path as BB's picker, so a provider switch
 * in a thread starts BB's handoff. `fallback` is BB's own control: shown where
 * this composer's pickers are read-only, until the selected model's catalog
 * entry is known, and for models with an agent option to choose from, which
 * `setSelection` cannot set.
 */
export function ComposerModelControls(props: { fallback: ReactNode }) {
  const hasFallback = Boolean(props.fallback);
  // Keep the same element while typing. React 19.2 keeps useEffectEvent callbacks at their
  // first render inside a memo component.
  const controls = useMemo(() => <ModelControls hasFallback={hasFallback} />, [hasFallback]);
  return (
    <HostControlContext.Provider value={props.fallback}>{controls}</HostControlContext.Provider>
  );
}

/**
 * BB's own control, read from context instead of a prop: the host hands over a new node on
 * every render, and as a prop it would re-render the pickers on every keystroke.
 */
const HostControlContext = createContext<ReactNode>(null);

function HostControl() {
  return useContext(HostControlContext);
}

/** Drawn from another machine's list until this one answers, so nothing in it can be picked. */
function isBorrowed(catalog: ModelCatalog, providerId: string | undefined) {
  const selected = providerId === undefined ? null : catalog.catalogFor(providerId);
  return selected?.status === "loading" && selected.borrowed === true;
}

/**
 * The provider after `providerId` among those the machine offers, with its default model
 * once this machine has listed it; BB picks the default otherwise. None while the list is
 * being read again, as a provider may just have been disabled.
 */
function nextProvider(
  catalog: ModelCatalog,
  providerId: string,
  backward: boolean,
): ComposerSelection | null {
  if (!catalog.providersKnown) return null;
  const next = cycleValue(
    catalog.providers.filter((candidate) => candidate.available).map((candidate) => candidate.id),
    providerId,
    backward,
  );
  if (!next) return null;
  const model = catalog.pickable(next).find((candidate) => candidate.isDefault);
  return model ? { providerId: next, model: model.model } : { providerId: next };
}

// The SDK exposes its fallback control as an opaque React node. Its menu
// portals still dispatch through the parent. Only remember a change committed
// by that interaction, never catalog hydration or a project fallback.
function useHostPick(
  selection: ComposerSelection | null,
  enabled: boolean,
  cancelPageEffort: (() => void) | null,
  controlsRef: React.RefObject<HTMLDivElement | null>,
) {
  const intent = useRef<ComposerSelection | null>(null);
  const mark = () => {
    if (!selection) return;
    const before = { ...selection };
    intent.current = before;
    setTimeout(() => {
      if (intent.current === before) intent.current = null;
    }, 0);
  };
  useLayoutEffect(() => {
    const before = intent.current;
    if (!before || !selection?.model || !selection.providerId) return;
    if (before.model === selection.model && before.providerId === selection.providerId) {
      if (selection.reasoningLevel && selection.reasoningLevel !== before.reasoningLevel) {
        intent.current = null;
        cancelPageEffort?.();
      }
      return;
    }
    intent.current = null;
    if (enabled) rememberModel(selection);
  }, [selection, enabled, cancelPageEffort]);
  return {
    control:
      enabled || cancelPageEffort ? (
        <div
          className="contents"
          ref={controlsRef}
          onClickCapture={mark}
          onChangeCapture={mark}
          onKeyDownCapture={(event) => {
            if (event.key === "Enter" || event.key === " ") mark();
          }}
        >
          <HostControl />
        </div>
      ) : (
        <HostControl />
      ),
    cycle(command: string) {
      if (
        enabled &&
        (command.startsWith("modelPicker.cycleModel") ||
          command.startsWith("modelPicker.cycleProvider"))
      )
        mark();
    },
  };
}

function resolvePickerEffort(
  requested: ComposerSelection,
  catalog: ModelCatalog,
  popup: EffortRequest | null,
  cancelPageEffort: (() => void) | null,
) {
  if (!popup) {
    if (requested.reasoningLevel) cancelPageEffort?.();
    return requested;
  }
  if (!requested.providerId && !requested.reasoningLevel) return requested;
  const target =
    requested.providerId && requested.model
      ? findCatalogModel(catalog.pickable(requested.providerId), requested.model)
      : undefined;
  return requestEffort(popup, requested, target);
}

function ModelControls(props: { hasFallback: boolean }) {
  const composer = usePickerComposer();
  const editable = hasEditablePickers(composer);
  const catalog = useModelCatalog(composer, editable && props.hasFallback);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latestPick = useRef(0);
  const controlsRef = useRef<HTMLDivElement>(null);
  const selection = composer.selection;
  const providerId = props.hasFallback && editable ? selection?.providerId : undefined;
  const provider = catalog.describe(providerId);
  const entry = providerId ? catalog.catalogFor(providerId) : undefined;
  const models = entry?.models ?? [];
  const model = findCatalogModel(models, selection?.model);
  const cancelPageEffort = useContext(CancelPageEffort);
  const popup = usePopupEffort(composer, entry?.status === "ready" ? model : undefined);
  const ownPickers = providerId !== undefined && model !== undefined && !needsBbPicker(model);
  const borrowed = isBorrowed(catalog, providerId);
  const host = useHostPick(selection, !!popup, cancelPageEffort, controlsRef);
  const listen = ownPickers || !!popup;
  const keybindings = useKeybindings(listen);
  /** Settles once BB has applied or refused the pick, so the effort slider can let go of it. */
  const apply = (
    requested: ComposerSelection,
    source: "effort" | "picker" = "picker",
  ): Promise<unknown> => {
    const pick = ++latestPick.current;
    // BB disables its own picker while the agent waits on a question or approval and hides the
    // composer to show it; the SDK has no flag for that, so a hidden composer takes no picks.
    if (controlsRef.current && !isAnchorInteractive(controlsRef.current)) {
      setError("Answer the agent's question first.");
      return Promise.resolve();
    }
    setPending(true);
    setError(null);
    const resolved = resolvePickerEffort(requested, catalog, popup, cancelPageEffort);
    return applySelection(composer, resolved).then(({ applied, error }) => {
      if (pick === latestPick.current) {
        if (popup && source === "effort" && applied && !error) rememberEffort(applied);
        if (popup && requested.model && applied && !error) rememberModel(applied);
        setError(error);
        setPending(false);
      }
      return applied;
    });
  };
  const { fanout, syncReasoningLevel } = useFanoutPickerBinding({ composer, catalog, apply });

  // BB's own picker handles its cycle shortcuts; where these pickers replace it, they do.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (borrowed || !selection || isImeComposing(event)) return;
    if (event.defaultPrevented) return;
    const platform = currentPlatform();
    const command = matchModelShortcut(
      event,
      modelShortcutBindings(keybindings, platform),
      platform,
    );
    if (!command) return;
    if (!ownPickers) return host.cycle(command);
    event.preventDefault();
    event.stopPropagation();
    const backward = command.endsWith("Backward");
    if (command.startsWith("modelPicker.cycleModel")) {
      // Off the list once disabled in Settings, or stale: only what is offered.
      const next = cycleValue(
        catalog.pickable(providerId).map((candidate) => candidate.model),
        model.model,
        backward,
      );
      if (next) void apply({ providerId, model: next });
    } else if (command.startsWith("modelPicker.cycleProvider")) {
      const next = nextProvider(catalog, providerId, backward);
      if (next) void apply(next);
    } else {
      const effort = buildTraits(provider, model, selection).effort;
      if (!effort) return;
      const next = cycleValue(
        effort.options.map((option) => option.id),
        effort.current ?? model.defaultReasoningEffort,
        backward,
      );
      if (next) void apply({ reasoningLevel: next }, "effort");
    }
  });
  useEffect(() => {
    // Keys pressed anywhere in this composer, before its editor sees them.
    const root = controlsRef.current?.closest<HTMLElement>("[data-t3-composer]");
    if (!listen || !root) return;
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    root.addEventListener("keydown", listener, true);
    return () => root.removeEventListener("keydown", listener, true);
  }, [listen]);

  const errorNote = error ? (
    <span role="alert" className="ml-1 max-w-48 truncate text-xs text-destructive" title={error}>
      {error}
    </span>
  ) : null;

  if (!ownPickers || !selection) {
    return (
      <>
        {pickerReservation(selection, provider, entry, error)}
        {host.control}
        {errorNote}
      </>
    );
  }
  const traits = buildTraits(provider, model, selection);

  return (
    <TooltipProvider>
      <div
        ref={controlsRef}
        data-t3-model-controls=""
        data-pending={pending ? "" : undefined}
        className="contents"
      >
        <ModelPicker
          catalog={catalog}
          providerId={selection.providerId}
          model={selection.model}
          disabled={borrowed}
          fanout={fanout}
          onSelect={(providerId, model) => void apply({ providerId, model })}
        />
        <TraitsPicker
          effort={traits.effort}
          speed={traits.speed}
          daybreak={traits.daybreak}
          bbPicker={traits.daybreak && !traits.daybreak.fixed ? <HostControl /> : null}
          switchKey={`${composer.key}|${selection.providerId}|${selection.model ?? ""}`}
          disabled={borrowed}
          onEffortChange={(reasoningLevel) => {
            syncReasoningLevel(reasoningLevel);
            return apply({ reasoningLevel }, "effort");
          }}
          onSpeedChange={(serviceTier) => void apply({ serviceTier })}
          onError={setError}
        />
        {errorNote}
      </div>
    </TooltipProvider>
  );
}

// Reserve the expected labels without guessing the visible selection. BB's
// picker remains authoritative until the catalog supplies the actual names.
function pickerReservation(
  selection: ComposerSelection | null,
  provider: CatalogProvider | undefined,
  entry: ProviderCatalog | undefined,
  error: string | null,
) {
  if (entry?.status !== "loading" || error || !selection?.model || !selection.providerId)
    return null;
  const { model, providerId, reasoningLevel } = selection;
  const label =
    listedModelName(providerId, model) ??
    model.replace(
      /^claude-(\w+)-(\d+)-(\d+)$/,
      (_, family, major, minor) =>
        family[0].toUpperCase() + family.slice(1) + " " + major + "." + minor,
    );
  const word =
    provider?.reasoningLevels?.find((item) => item.id === reasoningLevel)?.label ??
    reasoningLevel?.replace(/^./, (letter) => letter.toUpperCase());
  return (
    <>
      <span data-t3-reserve="model" aria-hidden="true">
        {modelLabel(providerId, label)}
      </span>
      {word && (
        <span data-t3-reserve="effort" aria-hidden="true">
          {word}
        </span>
      )}
    </>
  );
}
