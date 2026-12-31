import {
  createContext,
  useContext,
  useInsertionEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useComposer, type PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import type { EditorSession } from "../editor/editor-session";
import { ComposerController } from "./controller";

/**
 * A holder that is replaced whenever a value its readers show has changed. The handle inside
 * stays the same object and always reads bb's current values.
 */
type HandleRevision = { composer: PluginComposerApi };

const DraftRevisionContext = createContext<HandleRevision | null>(null);
const PickerRevisionContext = createContext<HandleRevision | null>(null);
const ControllerContext = createContext<ComposerController | null>(null);

/**
 * Reads bb's composer once for the whole composer and shares the handle, and the controller of
 * what this plugin adds to it, with everything inside.
 *
 * BB renders the composer host once per keystroke to publish the latest draft. Sharing the
 * handle here lets draft readers update while pickers skip draft-only changes.
 */
export function ComposerHandleProvider({ children }: { children: ReactNode }) {
  const composer = useComposer();
  // bb may rebuild the scope object for an unchanged scope, so compare it by value.
  const scope = JSON.stringify(composer.scope);
  const { key, selection } = composer;
  // `text`, `isEmpty` and `attachmentCount` are derived from `draft`.
  const { draft, layout, isRunning, isSubmitting, isSubmittingBlocked, submittingBlockedReason } =
    composer;

  const pickerRevision = useMemo<HandleRevision>(
    () => ({ composer }),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps, react/memo-dependencies -- the values are the trigger: a new holder tells the readers one of them changed.
    [composer, key, scope, selection],
  );
  const draftRevision = useMemo<HandleRevision>(
    () => ({ composer }),
    // oxlint-disable-next-line react/exhaustive-effect-dependencies, react-hooks/exhaustive-deps -- as above.
    [
      composer,
      // oxlint-disable-next-line react/memo-dependencies -- as above.
      key,
      scope,
      selection,
      draft,
      layout,
      isRunning,
      isSubmitting,
      isSubmittingBlocked,
      submittingBlockedReason,
    ],
  );

  const isTouch = usePointerCoarse();
  const [controller] = useState(() => new ComposerController(composer, isTouch));
  useInsertionEffect(
    () => controller.editor.connect(composer, isTouch),
    [composer, controller, isTouch],
  );

  return (
    <ControllerContext.Provider value={controller}>
      <PickerRevisionContext.Provider value={pickerRevision}>
        <DraftRevisionContext.Provider value={draftRevision}>
          {children}
        </DraftRevisionContext.Provider>
      </PickerRevisionContext.Provider>
    </ControllerContext.Provider>
  );
}

/** This composer's controller, which is the same for as long as the composer is mounted. */
export function useComposerController(): ComposerController {
  const controller = useContext(ControllerContext);
  if (controller === null) throw new Error("No ComposerHandleProvider above this component");
  return controller;
}

/** This composer's editor. */
export function useEditorSession(): EditorSession {
  return useComposerController().editor;
}

function useRevision(context: typeof DraftRevisionContext): PluginComposerApi {
  const revision = useContext(context);
  if (revision === null) throw new Error("No ComposerHandleProvider above this component");
  return revision.composer;
}

/** The composer handle. The caller re-renders when any value on the handle changes. */
export function useComposerHandle(): PluginComposerApi {
  return useRevision(DraftRevisionContext);
}

/**
 * The composer handle for a picker. The caller re-renders only when `selection`, `scope` or
 * `key` changes, so read the handle's other values in event handlers, never while rendering.
 */
export function usePickerComposer(): PluginComposerApi {
  return useRevision(PickerRevisionContext);
}
