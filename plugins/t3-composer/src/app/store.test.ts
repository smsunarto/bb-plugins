import { expect, it, vi } from "vite-plus/test";
import { HostSlot, Store } from "./store";

class Count extends Store {
  #count = 0;
  readonly read = () => this.#count;
  add() {
    this.#count += 1;
    this.changed();
  }
}

it("keeps a listener that subscribed again when its first subscription ends twice", () => {
  const count = new Count();
  const heard = vi.fn();
  const stop = count.subscribe(heard);
  stop();
  count.subscribe(heard);
  stop();
  count.add();
  expect(heard).toHaveBeenCalledOnce();
  expect(count.read()).toBe(1);
});

it("serves from the host attached last, whichever is released first", () => {
  const slot = new HostSlot<string>();
  const releaseOld = slot.attach("old");
  const releaseNew = slot.attach("new");
  releaseOld();
  expect(slot.current).toBe("new");
  releaseNew();
  expect(slot.current).toBeNull();
});
