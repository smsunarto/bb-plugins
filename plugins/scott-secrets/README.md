# Secrets

Fork of bb's built-in Secrets plugin (`get-bb/bb/plugins/secrets`), published as
`@smsunarto/bb-plugin-scott-secrets` with plugin ID `scott-secrets`.

Forked from [`get-bb/bb/plugins/secrets`](https://github.com/get-bb/bb/tree/desktop-v0.49.0/plugins/secrets)
at `desktop-v0.49.0` (`7b26cae79ec978fafd0a5db0e8517e94f12eb8f4`, 2026-11-06;
latest `plugins/secrets` commit in that release was `6d5597d2851d4cef6d2fa22301d828daa6fbf319`,
2026-11-05).

Last synced with upstream `main` at `400594e4b85e080ba1ba49e3cc44e24fde9eeec9`
on 2026-12-06 (latest `plugins/secrets` commit `70167bcd251d4e103f97ecfe68f6ded0bf8066b0`,
[#8977](https://github.com/get-bb/bb/pull/8977)). bb `desktop-v0.51.0` ships no
`plugins/secrets` change after the previous sync point (`b0ddaad7`, 2026-11-26).
bb `desktop-v0.52.0` (`d7a3c5d7`, 2026-12-10) ships two after this sync point:
[#9152](https://github.com/get-bb/bb/pull/9152) (`101aad05`), which renames the
skill's "workspace sandbox" to "folder sandbox" and is ported, and
[#9223](https://github.com/get-bb/bb/pull/9223) (`ec9b087e`), skipped below.

Checked again on 2026-12-29 through `c037f344bd337225497b08148dec2e0e00b0f008`, which includes
bb `desktop-v0.52.1`. Ported: [#10439](https://github.com/get-bb/bb/pull/10439) (`7159c572`),
the skill's numbered steps and "When it fails" list, with this fork's sudo section, plugin ID and
stricter `--host` rules kept.

## Local changes

- Keeps `bb secret request` compatible with bb's built-in Secrets plugin, including
  `--host`/`--machine` for threads without a host, with two stricter rules than upstream:
  - `--host` resolves like bb's `resolveMachineId`, over every machine including ones still
    being created: an exact machine ID first, then a name only one machine has. An ambiguous
    name is refused with the matching IDs, a machine that is still being created or is
    disconnected is refused as `machine_unavailable`, and the form shows the machine's name
    and ID. Upstream takes the first connected machine whose ID or name matches.
  - A thread with a host may name only that host; a different machine is refused
    (`host_mismatch`). Upstream lets a hosted thread write to any machine, which would let a
    request bound to one machine (such as a Captain secret step) write to another.
- The `request` RPC needs a `cwd` only for a relative `writeEnv`. Upstream requires one
  for every hosted-thread request without `host`.
- The `request` RPC refuses expected failures with bb's refusal codes instead of a handler
  error: `forbidden` for `host_mismatch`, `invalid` for bad input and routing
  (`ambiguous_host`, `unknown_host`, `missing_host`, …), and `conflict` for
  `machine_unavailable`, a cancelled form, or a repeated write conflict. The specific reason
  is the refusal's one issue message.
- Registers the `request` RPC under this plugin's ID: callers use
  `plugins.callRpc({ pluginId: "scott-secrets", method: "request", … })`, not `"secrets"`.
- Adds `bb secret sudo -- <argv>` to run commands through `/usr/bin/sudo -S`
  on the thread's host, showing an approval form on the first call in a thread
  and caching the password only in host-worker memory for a configurable window
  (`sudoCacheMinutes`, default 15 minutes). `--host` applies to `request` only.
- Adds `bb secret forget-sudo` to drop the cached password for the current thread.
- Tests run on `bun test`, not upstream's vitest.

## Upstream changes skipped

- Dependency bumps in upstream's `package.json` (#8817, #8847, #8858, #8863, #8868):
  this package does not depend on those packages; it uses its own dotenv parser and
  `bun test`.
- [#7882](https://github.com/get-bb/bb/pull/7882) vitest global setup and the
  [#8910](https://github.com/get-bb/bb/pull/8910) test deletions: upstream's vitest
  suite only.
- [#9223](https://github.com/get-bb/bb/pull/9223) (`ec9b087e`) swaps the request
  form's `animate-spin` loader for bb's `ActivityMotion`, and
  [#10555](https://github.com/get-bb/bb/pull/10555) (`cc338235`) steps it. The fork draws no loader.
- [#10427](https://github.com/get-bb/bb/pull/10427), [#10561](https://github.com/get-bb/bb/pull/10561)
  and [#10567](https://github.com/get-bb/bb/pull/10567) move the built-in to the preview
  `@get-bb/plugin` API.

## Upstream changes deferred to a shared lockfile update

- [#8820](https://github.com/get-bb/bb/pull/8820) (`bf0a4225`) bumps `@types/react` to
  `^19.3.3`. This package declares `@types/react` too, but the root `bun.lock` resolves
  it to `19.3.0` for every workspace, so the bump waits for a repository-wide update.

## Upstream changes not yet adopted

The pinned `@get-bb/plugin-sdk` (BB 0.51.0's `0.6.216`) has what these need; they
are not ported yet:

- [#7796](https://github.com/get-bb/bb/pull/7796) (`343b5e83`): its
  `experimental_sliceUtf16Head` SDK import requires `bbPluginSdk >=0.6.161`;
  `clamp()` in `src/server/shared.ts` adapts the surrogate-pair-safe slice locally.
- [#7875](https://github.com/get-bb/bb/pull/7875) (`bce7015f`): migrating to
  `experimental_BbHttpError` and dropping the CLI error wrapper requires
  `bbPluginSdk >=0.6.173` and server-side `--json` failure envelopes.
