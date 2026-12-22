import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_useEnvironment as useEnvironment,
  useComposers,
  type ComposerSelection,
  type NewThreadRequest,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import type { SideChatDefaults } from "../../shared/side-chats.ts";
import { ENVIRONMENT_LABEL_VAR } from "./composer-styles.ts";

/** The padding bb gives the composer at the foot of a chat, so one can replace the other in place. */
const COMPOSER_FRAME = "mx-auto w-full max-w-[760px] shrink-0 px-4 pb-4 pt-2";

/**
 * Where a new side chat's draft is kept, apart from every other composer's. T3 Composer knows a
 * side chat by this prefix (plugins/t3-composer/src/side-chat-composer.ts).
 */
export function sideChatDraftKey(parentThreadId: string): string {
  return `side-chat-composer-${parentThreadId}`;
}

export function isSideChatComposer(
  { key, scope }: Pick<PluginComposerApi, "key" | "scope">,
  parentThreadId: string,
): boolean {
  return scope.kind === "new-thread" && key.includes(`${sideChatDraftKey(parentThreadId)}-`);
}

/** What the pickers were left on when the composer last closed, and the defaults they began from. */
interface KeptPicks {
  readonly defaults: SideChatDefaults;
  readonly selection: ComposerSelection;
}
const keptPicks = new Map<string, KeptPicks>();

/** Forget every kept pick (used by tests). */
export function clearKeptPicks(): void {
  keptPicks.clear();
}

/** The picks to open with: the ones left here, unless the parent has moved to others since. */
function openWith(parentThreadId: string, defaults: SideChatDefaults): KeptPicks {
  const kept = keptPicks.get(parentThreadId);
  const current = kept && JSON.stringify(kept.defaults) === JSON.stringify(defaults);
  return { defaults, selection: current ? kept.selection : defaults };
}

function appendToDraft(composer: PluginComposerApi, text: string): void {
  composer.replace((current) => ({
    text: current.text.trim() ? `${current.text.trimEnd()}\n\n${text}` : text,
    mentions: current.mentions,
  }));
}

/**
 * Reaches the composer on screen by its draft key: `NewThreadComposer` hands out no handle.
 * It re-renders on every keystroke in any composer, so it stays a component of its own.
 */
function ComposerLink({
  parentThreadId,
  insertText,
  onInserted,
  onSelection,
}: {
  parentThreadId: string;
  insertText: string | null;
  onInserted: () => void;
  onSelection: (selection: ComposerSelection) => void;
}) {
  const composer = useComposers().find((item) => isSideChatComposer(item, parentThreadId));
  const selection = composer?.selection ?? null;
  useEffect(() => {
    if (selection) onSelection(selection);
  }, [selection, onSelection]);
  useEffect(() => {
    if (!composer || insertText === null) return;
    appendToDraft(composer, insertText);
    onInserted();
  }, [composer, insertText, onInserted]);
  return null;
}

export function NewSideChatComposer({
  parentThreadId,
  defaults,
  focusRequest,
  insertText,
  onInserted,
  onSubmit,
}: {
  parentThreadId: string;
  defaults: SideChatDefaults;
  /** Undefined until the user asks for a new side chat, so an opening tab takes no focus. */
  focusRequest: number | undefined;
  /** Text to add to the draft, such as a question that could not be sent. */
  insertText: string | null;
  onInserted: () => void;
  onSubmit: (request: NewThreadRequest) => Promise<void>;
}) {
  const [touched, setTouched] = useState(false);
  const touch = () => setTouched(true);
  const [seed, setSeed] = useState(() => openWith(parentThreadId, defaults));
  // A changed seed resets every picker, so new defaults are taken only while nobody has used it.
  if (seed.defaults !== defaults && !touched) setSeed(openWith(parentThreadId, defaults));

  const submittedRef = useRef(false);
  const keepSelection = useCallback(
    (selection: ComposerSelection) => {
      if (!submittedRef.current) {
        keptPicks.set(parentThreadId, { defaults: seed.defaults, selection });
      }
    },
    [parentThreadId, seed.defaults],
  );
  const submit = useCallback(
    async (request: NewThreadRequest) => {
      await onSubmit(request);
      submittedRef.current = true;
      keptPicks.delete(parentThreadId);
    },
    [onSubmit, parentThreadId],
  );

  const { environmentId } = defaults;
  const environment = useEnvironment(environmentId ?? "");
  const environmentLabel = environment.status === "ready" ? environment.environment.label : "";
  return (
    <div
      data-ks-side-chat-composer={environmentId ? "" : "no-environment"}
      className={COMPOSER_FRAME}
      style={{ [ENVIRONMENT_LABEL_VAR]: JSON.stringify(environmentLabel) } as CSSProperties}
      onPointerDownCapture={touch}
      onKeyDownCapture={touch}
    >
      <NewThreadComposer
        draftKey={sideChatDraftKey(parentThreadId)}
        defaultProjectId={defaults.projectId}
        defaultEnvironment={environmentId ? { type: "reuse", environmentId } : undefined}
        defaultProviderId={seed.selection.providerId}
        defaultModel={seed.selection.model}
        defaultReasoningLevel={seed.selection.reasoningLevel}
        defaultServiceTier={seed.selection.serviceTier}
        defaultPermissionMode={seed.selection.permissionMode}
        focusRequest={focusRequest}
        onSubmit={submit}
      />
      <ComposerLink
        parentThreadId={parentThreadId}
        insertText={insertText}
        onInserted={onInserted}
        onSelection={keepSelection}
      />
    </div>
  );
}

/** Holds the composer's place while the chat it belongs to loads. */
export function ComposerPlaceholder() {
  return (
    <div data-testid="side-chats-loading" className={cn(COMPOSER_FRAME, "pb-6")}>
      <Skeleton className="mt-9 h-24 w-full rounded-2xl max-md:h-30" />
    </div>
  );
}
