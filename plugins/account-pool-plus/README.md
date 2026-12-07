# Account Pooler+ (`account-pool-plus`)

Full fork of BB's built-in Account Pooler with **Claude** and **Codex** pooling.

## How accounts are pooled

- **Claude & Codex:** Server-side HTTP proxy hub mounted at `/api/v1/plugins/account-pool-plus/http`, contributing machine-scoped hub env vars to `claude-code` and `codex`.

## Upgrading past Antigravity pooling (BBP-271)

Antigravity (Gemini OAuth profile) pooling was removed with our Antigravity provider plugin; bb's built-in `acp-antigravity` replaces it. On its first start, this version deletes any stored Antigravity pool accounts and their secret files, which hold only host paths. It cannot reach the hosts, so each account's OAuth profile, with its tokens, stays on its checkout host under `~/.bb-plugins/account-pool-plus/antigravity-profiles/<profileId>/`.

To clean up, before upgrading:

1. Record each Antigravity account's host and profile id from `bb pool account list --json` (`antigravityHostId`, `antigravityProfileId`).
2. Remove the account with `bb pool account remove`. It can report success while the host is offline, without deleting the profile.
3. On each recorded host, check that the profile directory is gone and delete it by hand if not. For a host that was offline, do this once it reconnects.

If you upgraded first, the account list is already gone: look for leftover directories under `~/.bb-plugins/account-pool-plus/antigravity-profiles/` on each host and delete them.

## Replacing `builtin:account-pool`

BB reserves plugin ID `account-pool` for `builtin:account-pool`. Disable `builtin:account-pool` before enabling `account-pool-plus` so `bb pool` CLI commands and `claude-code`/`codex` env contributions do not collide.

## Upstream sync

Upstream is bb's built-in Account Pooler, [`get-bb/bb` `plugins/account-pool`](https://github.com/get-bb/bb/tree/main/plugins/account-pool).

- **Forked from** `65477919199db8e37ec95e0e86b4efc7d69e72b0` (2026-11-25). The fork commit did not record it; it is the upstream tree closest to the first fork commit.
- **Last synced** at `b007ffd1864ca7d877c79addbd0f910a79862e44` (2026-12-05), the newest commit touching `plugins/account-pool` on `main` on 2026-12-06. bb 0.51.0 (`desktop-v0.51.0`) ships the plugin as of `a625bfb6b`; this sync goes past it to `main`.

Kept on purpose, unlike upstream:

- Plugin ID `account-pool-plus`, hub route `/api/v1/plugins/account-pool-plus/http`, and our name, branding and README.
- UI from `@bb-plugins/ui` in our own settings layout, including the Anthropic and Codex upstream URL fields under Advanced, which upstream removed from settings in `69a71af6d`.
- Our error states, phone touch targets and per-surface errors, the trimmed test suite, and `bb` / `bbPluginSdk` engine ranges and dev dependencies pinned to this repository's lockfile.
- Fixes on top of upstream's code, from the 2026-12-06 sync review:
  - Active means the account the next fresh request would be routed to now, computed by the router's own selection and hold logic from one quota read per account. Upstream marks every `spread` account and nothing before a first success; ours marks one account per provider, a fresh pool included, and keeps a short-held account marked because requests wait for it.
  - Active is computed only when status is read; the request path does no Active work. The settings page keeps it fresh by reading status when it opens, on account and config events, on window focus, every 30 seconds while visible and connected, and once when the connection returns.
  - To share the router with status, `select` is split into a side-effect-free `pick` and `affinityPick`, and `forward`'s hold handling into `holdStep`. Upstream changes to those parts of `hub.ts` no longer apply as patches; port them by hand.
  - A nested server clears an inherited `ANTHROPIC_CUSTOM_HEADERS` whenever its Claude threads do not route through the parent pool, so a newer parent's pool header never reaches a hub that is not the parent.
  - Config writes run one at a time, so two overlapping saves both persist.
  - The settings page re-reads status when the config changes elsewhere, keeps an unrelated invalid draft and its error when another setting saves, and keeps a status cache written before `active` existed.
  - Status reads run one at a time: refreshes within 150 ms share one read, an event during a read queues one follow-up read after it, and focus or the 30-second poll is skipped while a read is in flight or the page is hidden, offline or reconnecting. A returning connection reads once. After the page closes, nothing starts a read and no reply touches the page or its saved copy.

Upstream changes skipped in the 2026-12-06 sync:

- `f463e0ff4` (`recordValue` on provider env entries): bb 0.51.0 validates env entries strictly and would reject the whole contribution. Port it once live bb runs Plugin SDK 0.6.231 or later.
- `69a71af6d` settings layout rework (Configuration card, core `ChoiceDropdownSetting`, settings list rows): its features are ported into our layout instead.
- `4f4b79007` (hub token in `ANTHROPIC_CUSTOM_HEADERS`), held: bb 0.51.0 records plugin env values verbatim in a thread's `provider.env-resolved` diagnostics, so the header would put one more copy of the reusable machine token there. Port it with `f463e0ff4` once core masks plugin env values. Stock bb 0.51.0 does not need it: the remote machine-auth proxy that replaces `Authorization` with the host key arrived after the 0.51.0 tag (`40401e074`, on `main` and nightly), so remote Claude Code still reaches the hub with `ANTHROPIC_AUTH_TOKEN`. On a bb build with that proxy, remote Claude requests fail with `401` until this commit is ported, and remote Claude model listing also needs upstream's `provider-claude-code` change from the same commit. The token in `ANTHROPIC_AUTH_TOKEN`, `CODEX_POOL_AUTH_TOKEN` and `BB_ACCOUNT_POOL_PARENT_TOKEN` is already recorded that way on 0.51.0; `bb pool token rotate` replaces a token that reached a transcript.
- `63f6613fc` (input focus ring), partly ported: its change to bb's shared `Input` does not apply to our `@bb-plugins/ui` inputs; its 4px gutter around the dialog's scroll body is ported, so the kit's outer focus rings are not clipped.
- Upstream's `app.test.tsx` changes (`69a71af6d` rewrites for its layout, `b007ffd18` deletions); our app tests cover our layout. `b007ffd18`'s deletions in `src/` tests are ported.
- Dependency bumps (`ccbc3ae96`, `bf0a42259`, `d14447c92`, `fc1ae5b3d`) and `a8786f510` (we already use the repository's temp-dir test setup).

Known upstream issues, present the same way on `get-bb/bb` `main` at `b007ffd18` and left for upstream to fix:

- `claude-adapter.ts`: a failing optional profile lookup after a usage 429 drops that response's `Retry-After`, so a manual refresh retries at once.
- `claude-adapter.ts`: an HTTP 200 usage response that does not parse counts as a successful refresh, and clears the failure state while old readings stay.
- `hub.ts`: retry availability ignores the per-provider transport backoff, so it reports ready while forwarding still returns 502 during the backoff.
- `hub.ts`: non-`stay` account selection reads each account's quota from SQLite inside the sort comparator, on every forwarded request.
- `hub.ts`: when one over-threshold account recovers, the request still waits for the other accounts' serial usage checks on the forwarding path.
