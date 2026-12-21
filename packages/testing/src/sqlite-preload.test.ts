import { expect, onTestFinished, test } from "bun:test";
import Database from "better-sqlite3";

function open() {
  const db = new Database(":memory:");
  onTestFinished(() => {
    db.close();
  });
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT)");
  return db;
}

test("an unbound insert aborts the transaction before writing a null key", () => {
  const db = open();
  const insert = db.prepare("INSERT INTO items VALUES (@id, @value)");
  const write = db.transaction(() => {
    insert.run();
    insert.run();
  });
  expect(write).toThrow();
  expect(db.prepare("SELECT * FROM items").all()).toEqual([]);
  expect(insert.run({ id: "first", value: null }).changes).toBe(1);
  expect(insert.run({ id: "next", value: "present" }).changes).toBe(1);
  expect(() => insert.run()).toThrow();
  expect(() => insert.run([])).toThrow();
});

test("reads cannot silently reuse a previous binding", () => {
  const db = open();
  const query = db.prepare("SELECT ? AS value");
  expect(query.get("first")).toEqual({ value: "first" });
  expect(() => query.get()).toThrow();
  expect(() => query.all()).toThrow();
  expect(() => [...query.iterate()]).toThrow();
  expect(query.get("second")).toEqual({ value: "second" });
  expect(db.prepare("SELECT '?' AS literal").get()).toEqual({ literal: "?" });
  expect(db.prepare("SELECT 1 WHERE 0").get()).toBeUndefined();
});
