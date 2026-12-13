import { describe, expect, test } from "vitest";
import { captainSession, pendingInteraction } from "../../test/test-host.ts";

/**
 * Data written before the Plan role was removed: a crew row, a fallback, a
 * served spec and a saved ladder that name `plan`, and Tasks rows attached
 * through the `Plan` and `Captain Plan · 2` presets. Each reads as no role.
 */
async function retiredHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Split the sidebar" },
      { key: "BBPLUGINS-3", title: "Old rung" },
    ],
  });
  const db = () => session.host.bb.storage.database();
  /** Dispatch Implement, then rewrite its records as a Plan thread's, with the given preset. */
  const planThread = async (key: string, presetName: string) => {
    const { host, captainId, dispatch } = session;
    const thread = await dispatch(key);
    const task = host.tasks.tasks.find((entry) => entry.key === key)!;
    host.attach(task.id, thread, presetName);
    host.metadata.set(`${thread} captain`, {
      crew: { captainId, taskId: task.id, taskKey: key, role: "plan", rung: 1, baseBranch: null },
    });
    const spec = JSON.stringify({ kind: "crew", captain: captainId, drive: null, role: "plan" });
    db().prepare("UPDATE crew_roles SET role = 'plan' WHERE thread_id = ?").run(thread);
    db()
      .prepare(
        `INSERT INTO served_instructions (thread_id, captain_id, spec, text, fingerprint, served_at)
         VALUES (?, ?, ?, '# Role: Plan', 'old', 1) ON CONFLICT (thread_id) DO UPDATE SET spec = excluded.spec`,
      )
      .run(thread, captainId, spec);
    host.updateThread(thread, { status: "idle" });
    return thread;
  };
  const expectTwoCleanPasses = async () => {
    const { pass } = session.host.server.check;
    expect([(await pass()).skipped, (await pass()).skipped]).toEqual([[], []]);
  };
  return { ...session, db, planThread, expectTwoCleanPasses };
}

const line = (stdout: string, thread: string) =>
  stdout.split("\n").find((entry) => entry.includes(thread)) ?? "";

describe("a retired Plan role in stored data", () => {
  test("status, check, banner, backfill and ladders treat stored Plan records as no role", async () => {
    const { host, captainId, as, asJson, rpc, db, planThread, expectTwoCleanPasses } =
      await retiredHost();
    const planned = await planThread("BBPLUGINS-2", "Plan");
    const rung = await planThread("BBPLUGINS-3", "Captain Plan · 2");
    host.addThread({ id: "thr_failed", status: "error", parentThreadId: captainId });
    db()
      .prepare(
        `INSERT INTO fallbacks (failed_thread_id, captain_id, task_id, task_key, role, from_rung,
           from_label, to_rung, to_label, base_branch, skipped, created_at)
         VALUES ('thr_failed', ?, 'task_x', 'BBPLUGINS-2', 'plan', 1, 'claude-code x high', 2,
           'codex y high', NULL, '[]', 1)`,
      )
      .run(captainId);

    expect(host.server.store.crewRole(planned)).toBeNull();
    expect(host.server.store.fallback("thr_failed")).toBeNull();

    // Old presets alone: one thread has no crew row at all, only its `Captain Plan · 2` attachment.
    db().prepare("DELETE FROM crew_roles WHERE thread_id = ?").run(rung);
    host.updateThread(planned, { hasPendingInteraction: true });
    host.interactions.set(planned, [
      pendingInteraction(planned, "int_plan", "secrets request: TOKEN"),
    ]);

    const status = await as(["status", "--all"]);
    expect(status.exitCode).toBe(0);
    for (const [id, key] of [
      [planned, "BBPLUGINS-2"],
      [rung, "BBPLUGINS-3"],
    ] as const) {
      expect(line(status.stdout, id)).toContain(key);
      expect(line(status.stdout, id)).not.toContain("Plan");
    }

    const before = host.sent.length;
    host.setNow(host.now() + 60 * 60_000);
    await expectTwoCleanPasses();
    // No stall wake, no instruction-change message, no fallback restart; and no row backfilled.
    expect(host.sent.slice(before)).toEqual([]);
    expect(host.server.store.crewRole(planned)).toBeNull();
    expect(host.server.store.hasCrewRow(rung)).toBe(false);

    const crew = await rpc<{ items: Record<string, unknown>[] }>("crew", { captainId });
    expect(crew.items).toContainEqual(
      expect.objectContaining({
        kind: "blocked",
        threadId: planned,
        task: "BBPLUGINS-2",
        role: null,
      }),
    );

    // An active child with a stored Plan row is not read again for a backfill.
    host.updateThread(planned, { status: "active" });
    const snapshots = () =>
      host.tasks.calls.filter(
        (call) => call.method === "crewSnapshot" && JSON.stringify(call.input).includes(planned),
      ).length;
    const snapBefore = snapshots();
    await expectTwoCleanPasses();
    expect(snapshots()).toBe(snapBefore);
    expect(host.server.store.hasCrewRow(planned)).toBe(true);

    // A saved Plan ladder is ignored by the ladders read and leaves the others editable.
    const rungSpec = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "xhigh" };
    host.server.store.setLadderJson("plan", JSON.stringify([rungSpec]), 1);
    const read = await rpc<{ roles: { role: string }[] }>("ladders");
    expect(read.roles.map((role) => role.role)).toEqual(["implement", "review"]);
    await expect(
      rpc("setLadder", { role: "implement", rungs: [{ ...rungSpec, reasoningLevel: "high" }] }),
    ).resolves.toMatchObject({ role: "implement", custom: true });
    await expect(rpc("setLadder", { role: "plan", rungs: null })).rejects.toThrow();

    // dispatch --role Plan is refused and points to Implement.
    const spawnsBefore = host.harness.inspection.sdk.callsTo("threads.spawn").length;
    const refused = await asJson(["dispatch", "BBPLUGINS-1", "--role", "Plan"]);
    expect(refused.result.exitCode).toBe(1);
    expect(refused.json.blockers).toEqual([
      {
        reason: "the Plan role is gone; Implement plans before it builds",
        fix: 'pass --role Implement; for research or design only, say "no code" in the brief',
      },
    ]);
    expect(host.harness.inspection.sdk.callsTo("threads.spawn").length).toBe(spawnsBefore);
  });

  test.each([
    ["plan crew row", false],
    ["plan attachment without row", true],
  ] as const)("%s: gets no role contract while dispatch is pending", async (_label, deleteRow) => {
    const { host, captainId, as, db, planThread, resolveConfig } = await retiredHost();
    const planned = await planThread("BBPLUGINS-2", "Plan");
    if (deleteRow) db().prepare("DELETE FROM crew_roles WHERE thread_id = ?").run(planned);
    const sessions: (string | null | undefined)[] = [];
    host.spawn.onSpawn = async () => {
      sessions.push(
        (await resolveConfig({ thread: { id: planned, parentThreadId: captainId } })).instructions,
      );
    };
    expect((await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"])).exitCode).toBe(0);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).not.toContain("# Role:");
  });
});
