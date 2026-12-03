// Browser fixture for tabs-focus-ring.test.ts: a button before the kit's tabs, and Radix's own
// trigger after them.
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { createRoot } from "react-dom/client";
import { Tabs, TabsList, TabsTrigger } from "../../src/tabs";

const NAMES = ["Labels", "Presets", "Folders", "Projects"];

createRoot(document.getElementById("root")!).render(
  <>
    <button type="button" data-outside="">
      Outside
    </button>
    <Tabs defaultValue="Labels">
      <TabsList aria-label="Kit">
        {NAMES.map((name) => (
          <TabsTrigger key={name} value={name} data-kit-tab={name}>
            {name}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
    <TabsPrimitive.Root defaultValue="Labels">
      <TabsPrimitive.List aria-label="Radix">
        {NAMES.map((name) => (
          <TabsPrimitive.Trigger key={name} value={name} data-radix-tab={name}>
            {name}
          </TabsPrimitive.Trigger>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  </>,
);
