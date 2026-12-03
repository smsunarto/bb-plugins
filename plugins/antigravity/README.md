# Antigravity Provider for bb

> **Deprecated.** bb 0.51.0 ships a built-in Antigravity provider, `acp-antigravity`, from the ACP providers plugin. Use it instead. This plugin is disabled on live and is no longer listed in `.bb/plugins.json`; the folder stays until it is removed.
>
> The built-in provider lacks this plugin's Google Cloud (Vertex AI) billing and its Usage Bar billing toggle, quota in Settings → Provider Usage, and CLI install/update from bb. It also does not offer the Gemini-only, ordered model list. Auto and Plan are available through the built-in provider's `mode` agent option.

First-class Google Antigravity (`agy`) provider plugin for bb.

## Features

- **Provider ID:** `antigravity` (always visible in the provider picker, with install/update support when `agy` is missing or outdated).
- **Permission & Plan modes:** Maps bb's `Accept Edits`, `Auto`, `Full`, and `/plan` composer action directly to `agy acp`'s native session modes (`accept-edits`, `auto`, `plan`), hiding the duplicate Agent Options `Mode` selector.
- **Manual compaction:** Supports `/compact` and `bb thread compact`.
- **Immediate reasoning discovery & picker order:** Enriches `model/list` from `agy models` so every model's reasoning efforts (`low`, `medium`, `high`, `xhigh`, or none) are known immediately on cold start, ordered with Gemini 4 flagships first.
- **Native skill & plugin roots:** Discovers `~/.gemini/config/skills`, workspace `.agents/skills` / `.agent/skills` / `_agents/skills` / `_agent/skills` (walking ancestors), and installed Antigravity plugins.
- **Health, quota, and CLI maintenance:** Reports CLI health, non-interactive quota windows via `agy -p /usage --output-format json` (wired into **Settings → Provider Usage** and `bb settings usage`), and install (`https://antigravity.google/cli/install.sh`) / update (`agy update`) actions.
- **Antigravity ACP dialect:** Classifies `invoke_subagent` as BB `delegation` items and emits typed `rateLimited` recovery hints for `RESOURCE_EXHAUSTED` / `429` quota errors.
- **Google Cloud billing:** With `googleCloudBilling` on and `googleCloudProject` set, `agy acp` launches with `AGY_ADC_AUTH=true`, `GOOGLE_CLOUD_PROJECT`, and `GOOGLE_CLOUD_LOCATION`, so model requests go to Vertex AI and bill that project instead of the Antigravity plan. Flipping it restarts each thread's `agy` at its next turn, which resumes the conversation under the new billing. Quota keeps reading the plan. Only models the project can use are offered, usually Gemini only, so a thread on a Claude or GPT model fails until billing is off again. Each host needs Application Default Credentials (`gcloud auth application-default login`). The `billing.get` / `billing.set` RPCs let other plugins, such as Usage Bar, read and flip it.
- **Headless:** Zero frontend bundle overhead; uses the monochrome Antigravity SVG mark with `iconTint`.
