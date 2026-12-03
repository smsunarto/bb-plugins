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
