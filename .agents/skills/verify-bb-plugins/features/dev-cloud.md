# Dev Cloud

Dev Cloud shuts down the cloud machine `scott-dev-cloud` after an hour without a running thread, and wakes it from a sidebar footer item with a panel.

## Sub-features

- `dc-icon` shows the state: a full cloud is on, a Z sleeps, a pulse is on its way, an exclamation mark is a problem.
- `dc-panel` says the state in words, with when the machine sleeps, what keeps it on, or what failed.
- `dc-wake` starts the machine once, however often it is pressed.
- `dc-sleep` stops it after the time in **Minutes until it sleeps**.

## How to get to it (user POV)

- Click the cloud in the sidebar footer, or **Dev Cloud** in **More footer actions** when the footer is full.

## Driving it with agent-browser

Preconditions:

- The doctor passes with `--plugin dev-cloud`.
- A stand-in for gcloud is in `$INST/home/.local/share/native-cli/bin/gcloud`. It keeps the machine's status in a file, answers `describe` with `{"status": …, "lastStartTimestamp": …}`, and changes the file on `start` and `stop`. Never put the real gcloud or its login on the test bb.
- `"$TB" machine rename <id> scott-dev-cloud` gives the test bb's own machine the name that the plugin looks for. It is always connected, so it stands for a machine that is on. Note its old name first.

- **Panel (`dc-panel`).** Click `[data-footer-item="plugin:dev-cloud/dev-cloud"] button`. The panel says `Awake · sleeps at …`.
- **Sleep (`dc-sleep`).** Set `idleMinutes` to 1. After two minutes the stand-in's log has one `stop`, and the panel says `Asleep`.
- **Wake (`dc-wake`).** Double-click **Wake**. The panel says `Waking up…`, and the log has one `start`.
- **Other states (`dc-icon`).** Answer `POST **/api/v1/plugins/dev-cloud/rpc/state` in the browser with a `View` from `plugins/dev-cloud/src/shared/contract.ts`.

## Gotchas

- Without that name, the panel says that bb has no such machine.
- A new footer item starts last, so it can be in the More menu.
- Remove the stand-in, unset `idleMinutes` and give the machine its old name back when done.
