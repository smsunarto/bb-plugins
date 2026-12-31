import { useTemplateChange } from "./useTemplateChange";
import { migrateTemplates } from "../../core/templates";
import { useEffect, useState } from "react";
import {
  experimental_showErrorToast as showErrorToast,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { OPEN_PROMPT_STASH_EVENT, type OpenPromptStashDetail } from "./events";

type DialogComponent = typeof import("./PromptStashDialog").default;

export function PromptStashOverlay() {
  const { mutate } = useTemplateChange();
  const [migration, setMigration] = useState<"failed" | "retrying" | null>(null);
  function migrate() {
    void migrateTemplates((entries) => mutate({ type: "add", entries })).then(
      () => setMigration(null),
      () => setMigration("failed"),
    );
  }
  useEffect(migrate, [mutate]);
  const [Dialog, setDialog] = useState<DialogComponent | null>(null);
  const [state, setState] = useState<{ open: boolean; composer: PluginComposerApi | null }>({
    open: false,
    composer: null,
  });

  useEffect(() => {
    let active = true;
    const onOpen = (event: Event) => {
      const detail =
        event instanceof CustomEvent ? (event.detail as OpenPromptStashDetail | null) : null;
      const composer = detail?.composer ?? null;
      if (Dialog) {
        setState({ open: true, composer });
        return;
      }
      void import("./PromptStashDialog").then(
        (mod) => {
          if (!active) return;
          setDialog(() => mod.default);
          setState({ open: true, composer });
          return undefined;
        },
        (error: unknown) =>
          showErrorToast({ error, fallbackMessage: "Could not open prompt templates" }),
      );
    };
    window.addEventListener(OPEN_PROMPT_STASH_EVENT, onOpen);
    return () => {
      active = false;
      window.removeEventListener(OPEN_PROMPT_STASH_EVENT, onOpen);
    };
  }, [Dialog]);

  if (!Dialog || !state.open) return null;
  return (
    <Dialog
      retryMigration={
        migration
          ? () => {
              setMigration("retrying");
              migrate();
            }
          : undefined
      }
      isMigrating={migration === "retrying"}
      open={state.open}
      composer={state.composer}
      onOpenChange={(open) => setState((prev) => (open ? prev : { ...prev, open: false }))}
    />
  );
}
