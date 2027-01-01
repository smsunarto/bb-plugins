import { expect, it } from "vite-plus/test";
import { HostSlot } from "./store";

it("serves from the host attached last, whichever is released first", () => {
  const slot = new HostSlot<string>();
  const releaseOld = slot.attach("old");
  const releaseNew = slot.attach("new");
  releaseOld();
  expect(slot.current).toBe("new");
  releaseNew();
  expect(slot.current).toBeNull();
});
