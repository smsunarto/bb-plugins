import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { SnoozeUndos } from "../lib/snooze-undos.ts";

const wrote = Promise.resolve(true);
const refused = Promise.resolve(false);

describe("SnoozeUndos", () => {
  it("forgets a snooze once its toast closes", () => {
    const undos = new SnoozeUndos();
    for (const id of ["a", "b", "c"]) undos.add(id, [id], wrote).close();
    assert.equal(undos.size, 0);
  });

  it("forgets a snooze once its Undo is taken, and takes it only once", async () => {
    const undos = new SnoozeUndos();
    const undo = undos.add("a", ["a"], wrote);
    const canWake = undo.undo();
    assert.equal(undos.size, 0);
    assert.equal(await canWake?.(), true);
    assert.equal(undo.undo(), null);
  });

  it("closes the Undo of the toast a re-snooze replaces", () => {
    const undos = new SnoozeUndos();
    const first = undos.add("a", ["a"], wrote);
    undos.add("a", ["a"], wrote);
    assert.equal(first.undo(), null);
    assert.equal(undos.size, 1);
  });

  it("keeps a closed later snooze while an older Undo can still be clicked", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote);
    undos.add("parent", ["parent", "child"], wrote).close();
    assert.equal(undos.size, 2);
    assert.equal(await child.undo()?.(), false, "the parent snooze wrote over the child");
    assert.equal(undos.size, 0);
  });

  it("wakes unless an overlapping later snooze wrote", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote);
    undos.add("parent", ["parent", "child"], refused);
    undos.add("other", ["other"], wrote);
    assert.equal(await child.undo()?.(), true);
  });

  it("wakes nothing when its own snooze did not write", async () => {
    const undos = new SnoozeUndos();
    assert.equal(await undos.add("a", ["a"], refused).undo()?.(), false);
  });

  it("ignores snoozes clicked after the Undo", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote);
    const canWake = child.undo();
    undos.add("parent", ["parent", "child"], wrote);
    assert.equal(await canWake?.(), true);
  });
});
