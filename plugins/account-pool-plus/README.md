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

## bb version

Needs bb 0.52 or later. Its provider env entries carry `recordValue` (Plugin SDK 0.6.231), which bb 0.51 rejects, failing the whole contribution. On 0.51 and earlier, use an earlier version of this plugin.

## Replacing `builtin:account-pool`

BB reserves plugin ID `account-pool` for `builtin:account-pool`. Disable `builtin:account-pool` before enabling `account-pool-plus` so `bb pool` CLI commands and `claude-code`/`codex` env contributions do not collide.

## Upstream sync

Upstream is bb's built-in Account Pooler, [`get-bb/bb` `plugins/account-pool`](https://github.com/get-bb/bb/tree/main/plugins/account-pool).

- **Forked from** `65477919199db8e37ec95e0e86b4efc7d69e72b0` (2026-11-25). The fork commit did not record it; it is the upstream tree closest to the first fork commit.
- **Last synced** at `desktop-v0.52.0` (`d7a3c5d71`, 2026-12-10): the 2026-12-06 sync at `b007ffd18` on `main`, plus `4f4b79007`, `f463e0ff4`, `1167184084` and `003f06633c`, the account-pool commits that sync held or that landed before the tag (BBP-354).

Kept on purpose, unlike upstream:

- Plugin ID `account-pool-plus`, hub route `/api/v1/plugins/account-pool-plus/http`, and our name, branding and README.
- UI from `@bb-plugins/ui` in our own settings layout, including the Anthropic and Codex upstream URL fields under Advanced, which upstream removed from settings in `69a71af6d`.
- Our error states, phone touch targets and per-surface errors, the trimmed test suite, and `bb` / `bbPluginSdk` engine ranges and dev dependencies pinned to this repository's lockfile.
- Fixes on top of upstream's code, from the 2026-12-06 sync review:
  - Active means the account the next fresh request would be routed to now, computed by the router's own selection and hold logic from one quota read per account. Upstream marks every `spread` account and nothing before a first success; ours marks one account per provider, a fresh pool included, and keeps a short-held account marked because requests wait for it.
  - Active is computed only when status is read; the request path does no Active work. The settings page keeps it fresh by reading status when it opens, on account and config events, on window focus, every 30 seconds while visible and connected, and once when the connection returns.
  - To share the router with status, `select` is split into a side-effect-free `pick` and `affinityPick`, and `forward`'s hold handling into `holdStep`. Upstream changes to those parts of `hub.ts` no longer apply as patches; port them by hand.
  - Config writes run one at a time, so two overlapping saves both persist.
  - The settings page re-reads status when the config changes elsewhere, keeps an unrelated invalid draft and its error when another setting saves, and keeps a status cache written before `active` existed.
  - Status reads run one at a time: refreshes within 150 ms share one read, an event during a read queues one follow-up read after it, and focus or the 30-second poll is skipped while a read is in flight or the page is hidden, offline or reconnecting. A returning connection reads once. After the page closes, nothing starts a read and no reply touches the page or its saved copy.

Upstream changes skipped in the 2026-12-06 sync:

- `69a71af6d` settings layout rework (Configuration card, core `ChoiceDropdownSetting`, settings list rows): its features are ported into our layout instead.
- `63f6613fc` (input focus ring), partly ported: its change to bb's shared `Input` does not apply to our `@bb-plugins/ui` inputs; its 4px gutter around the dialog's scroll body is ported, so the kit's outer focus rings are not clipped.
- Upstream's `app.test.tsx` changes (`69a71af6d` rewrites for its layout, `b007ffd18` deletions); our app tests cover our layout. `b007ffd18`'s deletions in `src/` tests are ported.
- Dependency bumps (`ccbc3ae96`, `bf0a42259`, `d14447c92`, `fc1ae5b3d`) and `a8786f510` (we already use the repository's temp-dir test setup).

Known upstream issues, present the same way on `get-bb/bb` `main` at `b007ffd18` and left for upstream to fix:

- `claude-adapter.ts`: a failing optional profile lookup after a usage 429 drops that response's `Retry-After`, so a manual refresh retries at once.
- `claude-adapter.ts`: an HTTP 200 usage response that does not parse counts as a successful refresh, and clears the failure state while old readings stay.
- `hub.ts`: retry availability ignores the per-provider transport backoff, so it reports ready while forwarding still returns 502 during the backoff.
- `hub.ts`: non-`stay` account selection reads each account's quota from SQLite inside the sort comparator, on every forwarded request.
- `hub.ts`: when one over-threshold account recovers, the request still waits for the other accounts' serial usage checks on the forwarding path.

Fixed on top of upstream's `desktop-v0.52.0` route port (`003f06633c`):

- A plugin's route token is bound to the plugin's installation (its `installedAt`, read with `getSource` each time the token authenticates). Once that plugin is uninstalled or reinstalled, the token gets 401 and is deleted, while the pool keeps running, and a route issued after a reinstall replaces it. Status lists plugin tokens as stored, so it can show a token of an uninstalled plugin until that token is next used. Upstream removes it only at the next pool start, and keeps it across a reinstall.
- Startup does not read the plugin catalog. Upstream reads it on every start to drop uninstalled plugins' tokens; here authentication refuses and deletes them.
- Settings offers Rotate only for machine tokens. Upstream also shows it on `plugin-<id>` rows, where `token.rotate` refuses them. A plugin token has no rotation; uninstalling the plugin revokes it.

Known upstream issue kept at `desktop-v0.52.0` (`1167184084`, ported as is):

- `hub.ts`: the pool's 429 `Retry-After` and Codex `resets_at` do not reflect restriction or credit recovery. A restricted account counts as reset-unknown, so a Codex spending cap with a known `individual_limit.reset_at` gets `Retry-After: 1` and no `resets_at`.
