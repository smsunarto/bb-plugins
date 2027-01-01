/** The rail's movable icons by themselves, for rail-drag.test.ts to drag in Chromium. */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ExperimentalSidebarNavigationItem as Item } from "@get-bb/plugin-sdk/app";
import { RailReorder, useMovableTile } from "../components/nav/rail-reorder.tsx";

const IDS = Array.from({ length: 12 }, (_, index) => `icon-${index}`);

function Tile({ id }: { id: string }) {
  return <button type="button" data-id={id} className="gtd-tile" {...useMovableTile(id, {})} />;
}

function Page() {
  const [ids, setIds] = useState<readonly string[]>(IDS);
  return (
    <nav>
      <div className="gtd-rail-scroll">
        <RailReorder
          items={ids.map((id) => ({ id, label: id }) as Item)}
          enabled
          onReorder={setIds}
          className="column"
        >
          {ids.map((id) => (
            <Tile key={id} id={id} />
          ))}
        </RailReorder>
      </div>
    </nav>
  );
}

createRoot(document.body.appendChild(document.createElement("div"))).render(<Page />);
