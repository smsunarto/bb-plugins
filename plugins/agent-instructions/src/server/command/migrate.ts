import { cliCommand } from "@get-bb/plugin-sdk";
import { formatMigrationReport, runMigration } from "../../source/migrate.ts";
import type { AgentInstructionsContext } from "../lib/context.ts";

export function migrateCommand(ctx: AgentInstructionsContext) {
  return cliCommand({
    summary: "Export the legacy SQLite catalog and KV rules to plain files (dry-run by default)",
    options: {
      apply: {
        type: "boolean",
        description: "Write the exported files and verify them on disk",
      },
      force: {
        type: "boolean",
        description: "Overwrite an existing non-empty source folder",
      },
      json: { type: "boolean", description: "Print the migration report as JSON" },
    },
    async run({ options }) {
      const unrestored = ctx.store.unrestoredBackup();
      if (options.apply === true && unrestored !== null) {
        // A new source/ would make the next boot delete the backup as stale, losing its edits.
        return {
          exitCode: 1,
          stderr: `Refusing to migrate: ${ctx.store.migrationBlocked() ?? `source/ awaits restore from ${unrestored}`}\n`,
        };
      }
      const report = await ctx.store.withLock(async () => {
        // Explicit CLI migration fails loudly on unreadable legacy KV state rather than dropping rules silently.
        const data = await ctx.store.readLegacyData({ lenient: false });
        const result = await runMigration({
          data,
          targetDir: ctx.store.sourceDir,
          tmpDir: ctx.store.tmpDir,
          markerPath: ctx.store.markerPath,
          apply: options.apply === true,
          force: options.force === true,
        });
        if (result.applied) {
          ctx.store.clearMigrationBlocked();
          ctx.store.restartWatch();
          await ctx.store.reloadUnlocked("disk");
        }
        return result;
      });

      if (report.applied) {
        await ctx.publisher.run();
        // Boot skipped mirror sync and watch setup while migration was blocked, and the reload
        // above emits nothing when the files already matched, so sync and re-watch every host now.
        void ctx.sync.syncAllConnected({ ensureWatch: true });
      }

      const exitCode = report.verification.ok ? 0 : 1;
      const stdout = options.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatMigrationReport(report);
      return { exitCode, stdout };
    },
  });
}
