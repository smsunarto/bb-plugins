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
        description:
          "Overwrite an existing non-empty source folder. While source/ is missing and only data.db can restore it, also export a data.db that holds no docs or skills, and skip legacy rules that cannot be read",
      },
      json: { type: "boolean", description: "Print the migration report as JSON" },
    },
    async run({ options }) {
      const outcome = await ctx.store.withLock(async () => {
        // Checked inside the lock so a call queued behind boot's load() sees its result.
        const refusal = ctx.store.migrateRefusal();
        if (options.apply === true && refusal !== null) return { refused: refusal };
        const force = options.force === true;
        // While legacy-blocked source/ is missing, so a thin export would replace the published catalog.
        const legacy = ctx.store.legacyBlocked();
        // Explicit CLI migration fails loudly on unreadable legacy KV state rather than dropping
        // rules silently; only inside the legacy block, as its advice says, may --force skip them,
        // in a dry run as in `--apply`.
        const skipRules = legacy && !(await ctx.store.legacyRulesReadable());
        const data = await ctx.store.readLegacyData({ lenient: skipRules });
        // A thin export is refused first: skipping the rules cannot make it a catalog.
        const thin =
          options.apply === true && legacy && !force ? await ctx.store.thinExport(data) : null;
        if (thin !== null) {
          return {
            refused: `${thin.reason}. To start empty, ${ctx.store.startEmptyStep()}, or pass --force.`,
          };
        }
        if (skipRules && !force) {
          return {
            refused:
              "the legacy rules saved before the migration cannot be read. To export data.db without them, pass --force.",
          };
        }
        let result;
        try {
          result = await runMigration({
            data,
            targetDir: ctx.store.sourceDir,
            tmpDir: ctx.store.tmpDir,
            markerPath: ctx.store.markerPath,
            apply: options.apply === true,
            force,
          });
        } catch (error) {
          // Still inside the lock, so the watcher cannot reload a source/ the swap left missing.
          if (options.apply === true) await ctx.store.recoverAfterFailedMigration();
          throw error;
        }
        if (result.applied) {
          // Backups and set-aside folders from earlier swaps stay; only their owner deletes them.
          ctx.store.clearMigrationBlocked();
          ctx.store.restartWatch();
          await ctx.store.reloadUnlocked("disk");
        }
        return { report: result, skippedRules: skipRules };
      });
      if ("refused" in outcome) {
        // A new source/ would replace the backup's catalog; restore the backup first.
        return { exitCode: 1, stderr: `Refusing to migrate: ${outcome.refused}\n` };
      }
      const { report, skippedRules } = outcome;

      if (report.applied) {
        // Boot skipped mirror sync and watch setup while migration was blocked, and the reload
        // above emits nothing when the files already matched, so sync and re-watch every host now.
        void ctx.sync.syncAllConnected({ ensureWatch: true });
        await ctx.publisher.run();
      }

      const exitCode = report.verification.ok ? 0 : 1;
      const stdout = options.json
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatMigrationReport(report);
      // While a block holds, its text is the advice for the kept folders.
      const blocked = ctx.store.migrationBlocked();
      const notes = [
        ...(skippedRules
          ? ["Skipped the legacy rules saved before the migration: they cannot be read."]
          : []),
        ...(blocked === null ? [] : [`Blocked: ${blocked}`]),
        ...[ctx.store.leftoversNote(await ctx.store.leftovers())].filter((n) => n !== null),
      ];
      return {
        exitCode,
        stdout,
        ...(notes.length === 0 ? {} : { stderr: `${notes.join("\n")}\n` }),
      };
    },
  });
}
