import { migrateTemplates } from "./migrate";
import { useTemplateChange } from "./useTemplateChange";

import { useEffect, useState } from "react";
import {
  experimental_showErrorToast as showErrorToast,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { shared } from "../window";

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
    const open = (composer: PluginComposerApi | null) => {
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
    const release = shared.templates.dialog.attach({ open });
    return () => {
      active = false;
      release();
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
