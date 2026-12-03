# Account Pooler+ (`account-pool-plus`)

Full fork of BB's built-in Account Pooler with **Claude** and **Codex** pooling.

## How accounts are pooled

- **Claude & Codex:** Server-side HTTP proxy hub mounted at `/api/v1/plugins/account-pool-plus/http`, contributing machine-scoped hub env vars to `claude-code` and `codex`.

## Replacing `builtin:account-pool`

BB reserves plugin ID `account-pool` for `builtin:account-pool`. Disable `builtin:account-pool` before enabling `account-pool-plus` so `bb pool` CLI commands and `claude-code`/`codex` env contributions do not collide.
