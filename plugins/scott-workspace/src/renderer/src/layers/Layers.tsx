// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/Layers.tsx.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The overlay stack (the mockup's #layer): modals get a scrim that closes them.
import { Fragment, type ReactElement } from "react";
import { dropLocal } from "../saver";
import { closeTop, useUI } from "../store";
import { ContextMenu } from "./ContextMenu";
import { DisplayPop } from "./Display";
import { Keys } from "./Keys";
import { Menu } from "./Menu";
import { QuickAdd } from "./QuickAdd";
import { TaskPanel } from "./TaskPanel";
import { Tags } from "./Tags";

export function Layers(): ReactElement {
  const { layers } = useUI();
  return (
    <div id="layer">
      {layers.map((l) => (
        <Fragment key={l.key}>
          {l.kind === "modal" ? (
            <div
              className={`scrim ${l.type === "menu" && l.spec.anchor ? "clear" : ""}`}
              onPointerDown={(e) => {
                e.preventDefault();
                // A tap outside a dialog dismisses it, as Esc does: the text kept for it goes (saver.ts useDialogText).
                if (l.type === "menu" && l.spec.keep) dropLocal(l.spec.keep.id, l.spec.keep.slot);
                closeTop();
              }}
            />
          ) : null}
          {l.type === "menu" ? <Menu spec={l.spec} /> : null}
          {l.type === "keys" ? <Keys /> : null}
          {l.type === "tags" ? <Tags /> : null}
          {l.type === "task" ? <TaskPanel id={l.id} /> : null}
          {l.type === "quick" ? (
            <QuickAdd status={l.status} draft={l.draft} project={l.project} onClose={closeTop} />
          ) : null}
          {l.type === "ctx" ? <ContextMenu x={l.x} y={l.y} /> : null}
          {l.type === "display" ? <DisplayPop right={l.right} top={l.top} /> : null}
        </Fragment>
      ))}
    </div>
  );
}
