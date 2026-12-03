# Account Pooler+ (`account-pool-plus`)

Full fork of BB's built-in Account Pooler with **Claude** and **Codex** pooling.

## How accounts are pooled

- **Claude & Codex:** Server-side HTTP proxy hub mounted at `/api/v1/plugins/account-pool-plus/http`, contributing machine-scoped hub env vars to `claude-code` and `codex`.

## Upgrading past Antigravity pooling (BBP-271)

Antigravity (Gemini OAuth profile) pooling was removed with our Antigravity provider plugin; bb's built-in `acp-antigravity` replaces it. On its first start, this version deletes any stored Antigravity pool accounts and their secret files, which hold only host paths. It cannot reach the hosts, so each account's OAuth profile stays on its checkout host under `~/.bb-plugins/account-pool-plus/antigravity-profiles/<profileId>/`. Delete that directory by hand, or remove the accounts with `bb pool account remove` before upgrading.

## Replacing `builtin:account-pool`

BB reserves plugin ID `account-pool` for `builtin:account-pool`. Disable `builtin:account-pool` before enabling `account-pool-plus` so `bb pool` CLI commands and `claude-code`/`codex` env contributions do not collide.
