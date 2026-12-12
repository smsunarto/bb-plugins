/**
 * Run in a fresh process by overlay-trigger-modality.test.tsx: imports every kit module that
 * imports overlay-trigger, with nothing imported earlier, and prints the document keydown and
 * pointerdown listeners added at import time as JSON.
 */
import { installDom } from "@bb-plugins/testing";

installDom();
const { installTestPluginRuntime } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();

const added: { type: string; capture: boolean }[] = [];
const original = document.addEventListener.bind(document);
document.addEventListener = ((type: string, listener: EventListener, options?: unknown) => {
  if (type === "keydown" || type === "pointerdown") {
    const capture =
      typeof options === "boolean"
        ? options
        : Boolean((options as AddEventListenerOptions)?.capture);
    added.push({ type, capture });
  }
  return original(type, listener, options as AddEventListenerOptions);
}) as typeof document.addEventListener;

await import("../../src/overlay-trigger");
await import("../../src/tooltip");
await import("../../src/responsive-overlay");
await import("../../src/dropdown-menu");
await import("../../src/select");
await import("../../src/popover");
await import("../../src/dialog");
await import("../../src/drawer");

process.stdout.write(JSON.stringify(added));
