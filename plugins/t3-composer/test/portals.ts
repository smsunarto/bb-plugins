/** Test support for screens that draw outside their slot, such as a dialog or a banner. */
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";

/** `renderSlot` for `mountUnanswered`, which reads what `container` holds: here the whole page. */
export const renderWithPortals = ((...args: Parameters<typeof renderSlot>) => {
  const slot = renderSlot(...args);
  const page = new Proxy(document.body, {
    get(body, key) {
      if (key === "isConnected") return slot.container.isConnected;
      const value: unknown = Reflect.get(body, key);
      return typeof value === "function" ? value.bind(body) : value;
    },
  });
  return { ...slot, container: page };
}) as typeof renderSlot;
