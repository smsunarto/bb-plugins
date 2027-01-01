import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { MIGRATIONS, openStore } from "./store.ts";

// Fixed schema versions: before the branch index, and as deployed after round three.
const BEFORE_BRANCH_INDEX = 39;
const BEFORE_NULL_BRANCH_BACKFILL = 42;

test.each([BEFORE_BRANCH_INDEX, BEFORE_NULL_BRANCH_BACKFILL])(
  "upgrading database version %i rechecks legacy inferences and preserves observed branches",
  (version) => {
    const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
    onTestFinished(() => harness.lifecycle.dispose());
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, version));
    const branch = db.prepare("INSERT INTO thread_branch(thread_id, branch) VALUES (?, ?)");
    branch.run("detached", null);
    branch.run("observed", "main");
    const key = "gh:acme/api:acme:main";
    const remember = db.prepare(
      "INSERT INTO thread_change(thread_id, change_key, host_id, host_name) VALUES (?, ?, ?, ?)",
    );
    for (const thread of ["detached", "never-read", "observed"])
      remember.run(thread, key, "host-a", "A");
    if (version === BEFORE_NULL_BRANCH_BACKFILL) {
      // This migration has already run on live and classified the two older row kinds differently.
      db.prepare("UPDATE thread_change SET inferred = 1 WHERE thread_id = ?").run("never-read");
    }
    const store = openStore(bb);
    expect(store.lastChange("detached")).toMatchObject({ key, inferred: true });
    expect(store.lastChange("never-read")).toMatchObject({ key, inferred: true });
    expect(store.lastChange("observed")).toMatchObject({ key, inferred: false });
  },
);
