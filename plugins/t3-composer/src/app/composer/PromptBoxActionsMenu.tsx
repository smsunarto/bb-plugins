import { useCallback, useRef } from "react";
import { Button } from "@bb-plugins/ui/button";
import { cn } from "@bb-plugins/ui/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import {
  experimental_useComposerContributions as useComposerContributions,
  type ExperimentalComposerContributions,
  type ExperimentalComposerMenuSelection,
  type ExperimentalComposerPromptAction as PromptBoxAction,
} from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "@bb-plugins/ui/icon";
import { COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS } from "@bb-plugins/ui/coarse-pointer-sizing";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@bb-plugins/ui/chrome-style-tokens";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { usePickerComposer } from "./composer-handle";
import { openPromptStashPicker } from "../templates/draft-templates";

type PromptBoxActionKind = PromptBoxAction["kind"];

interface PromptBoxActionsMenuProps {
  actions?: readonly PromptBoxAction[];
  onAttach?: () => void;
  onAction: (action: PromptBoxAction) => void;
  onOpenPromptStash?: () => void;
  plugins?: Pick<ExperimentalComposerContributions, "plusMenuItems" | "MenuEntry">;
}

export function ComposerPlusMenuSlot(
  props: Omit<PromptBoxActionsMenuProps, "plugins" | "onOpenPromptStash">,
) {
  const plugins = useComposerContributions();
  const composer = usePickerComposer();
  const onOpenPromptStash =
    composer.scope.kind === "queued-message" ? undefined : () => openPromptStashPicker(composer);
  return (
    <PromptBoxActionsMenu {...props} plugins={plugins} onOpenPromptStash={onOpenPromptStash} />
  );
}

const PROMPT_ACTION_PRESENTATION = {
  skills: {
    label: "Skills",
    icon: "Zap",
  },
  plan: {
    label: "Plan",
    icon: "ListTodo",
  },
  goal: {
    label: "Goal",
    icon: "Target",
  },
} as const satisfies Record<PromptBoxActionKind, { label: string; icon: IconName }>;

const PROMPT_ACTION_ORDER: readonly PromptBoxActionKind[] = ["skills", "plan", "goal"];

function orderedPromptActions(actions: readonly PromptBoxAction[]): PromptBoxAction[] {
  return PROMPT_ACTION_ORDER.flatMap((kind) => {
    const action = actions.find((candidate) => candidate.kind === kind);
    return action ? [action] : [];
  });
}

const NO_PROMPT_ACTIONS: readonly PromptBoxAction[] = [];

function PromptStashMenuItem({
  showSeparator,
  onSelect,
}: {
  showSeparator: boolean;
  onSelect: () => void;
}) {
  return (
    <>
      {showSeparator ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem onSelect={onSelect}>
        <Icon name="Archive" className="size-4 text-muted-foreground" aria-hidden />
        Prompt templates
      </DropdownMenuItem>
    </>
  );
}

export function PromptBoxActionsMenu({
  actions = NO_PROMPT_ACTIONS,
  onAttach,
  onAction,
  onOpenPromptStash,
  plugins,
}: PromptBoxActionsMenuProps) {
  const pluginItems = plugins?.plusMenuItems ?? [];
  const selectedItemRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pluginSelectionRef = useRef<ExperimentalComposerMenuSelection | null>(null);
  const isCompactViewport = useIsCompactViewport();
  const visibleActions = orderedPromptActions(actions).filter((action) => action.text.length > 0);
  const clearSelectedActionAfterClose = useCallback(() => {
    const clear = () => {
      selectedItemRef.current = false;
      pluginSelectionRef.current = null;
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(clear);
      return;
    }
    setTimeout(clear, 0);
  }, []);
  const restorePluginComposerFocus = useCallback((selection: ExperimentalComposerMenuSelection) => {
    const activeElement = document.activeElement;
    const pluginMovedFocus =
      activeElement !== null &&
      activeElement !== document.body &&
      activeElement !== triggerRef.current &&
      activeElement !== selection.selectedElement &&
      activeElement.isConnected;
    if (!pluginMovedFocus) {
      selection.restoreComposerFocus();
    }
  }, []);

  if (visibleActions.length === 0 && !onAttach && !onOpenPromptStash && pluginItems.length === 0) {
    return null;
  }

  const triggerClassName = cn(
    COARSE_POINTER_PROMPT_ICON_ACTION_BUTTON_CLASS,
    CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS,
  );

  // On phones the + opens the OS file picker directly (iOS shows its Photo
  // Library / Take Photo / Choose Files menu); the click must stay synchronous
  // inside the tap so the browser treats it as a user gesture. Cancelling the
  // press keeps focus in the editor, so an open keyboard stays up, as the
  // submit button does.
  if (isCompactViewport && onAttach) {
    return (
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label="Attach files"
        data-t3-composer-actions-menu=""
        className={triggerClassName}
        onPointerDown={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onAttach}
      >
        <Icon name="Plus" className="size-5" />
      </Button>
    );
  }

  return (
    <DropdownMenu
      modal={false}
      onOpenChange={(open) => {
        if (!open) {
          clearSelectedActionAfterClose();
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Prompt actions"
          data-t3-composer-actions-menu=""
          className={triggerClassName}
        >
          <Icon name="Plus" className="size-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label="Prompt actions"
        data-t3-composer-menu=""
        align="start"
        side="bottom"
        sideOffset={4}
        className="w-64"
        mobileTitle="Prompt actions"
        onCloseAutoFocus={(event) => {
          if (selectedItemRef.current) {
            event.preventDefault();
            const pluginSelection = pluginSelectionRef.current;
            if (pluginSelection) {
              restorePluginComposerFocus(pluginSelection);
            }
          }
        }}
      >
        {onAttach ? (
          <>
            <DropdownMenuItem
              onSelect={() => {
                selectedItemRef.current = true;
                onAttach();
              }}
            >
              <Icon name="Paperclip" className="size-4 text-muted-foreground" aria-hidden />
              Attach files
            </DropdownMenuItem>
            {visibleActions.length > 0 ? <DropdownMenuSeparator /> : null}
          </>
        ) : null}
        {visibleActions.map((action) => {
          const presentation = PROMPT_ACTION_PRESENTATION[action.kind];
          return (
            <DropdownMenuItem
              key={action.kind}
              onSelect={() => {
                selectedItemRef.current = true;
                onAction(action);
              }}
            >
              <Icon name={presentation.icon} className="size-4 text-muted-foreground" aria-hidden />
              {presentation.label}
            </DropdownMenuItem>
          );
        })}
        {onOpenPromptStash ? (
          <PromptStashMenuItem
            showSeparator={Boolean(onAttach) || visibleActions.length > 0}
            onSelect={() => {
              selectedItemRef.current = true;
              onOpenPromptStash();
            }}
          />
        ) : null}
        {plugins?.plusMenuItems.map((contribution) => (
          <plugins.MenuEntry
            key={contribution.key}
            kind="plus"
            contribution={contribution}
            onSelected={(selection) => {
              selectedItemRef.current = true;
              pluginSelectionRef.current = selection;
              queueMicrotask(() => restorePluginComposerFocus(selection));
            }}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
