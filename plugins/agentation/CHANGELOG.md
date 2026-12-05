# @smsunarto/bb-plugin-agentation

## Unreleased

### Patch Changes

- With reduced motion on, the vendored toolbar's animations stop moving: its once-per-page entrance is a 150 ms fade instead of a 0.5 s spin from half size, upstream's hide animation a fade instead of a shrink, the badge, theme icon, menus and layout-mode placements fade instead of scaling or springing, marker and number rolls settle at once, and the MCP status dots stop pulsing. Opening and closing feedback mode from bb stays instant.
- The review panel leads each card with the note's text, names the clicked element as people do (`button "Dismissed"` instead of a React component chain), and heads each group with the source thread's title or the page's label instead of a route id. An assigned card reads `sent to <thread title>`. Selector, React, source and owner fold into a closed **Details** disclosure.
- Closed cards keep full contrast (muted text instead of 60% opacity), and metadata is 12px instead of 11px.
- Only assigned annotations show a reply field; while any open note is staged, one line under the filter says where to send it. The header's `N open` now counts what the **Open** filter lists (pending plus acknowledged). An agent's note on an open item reads `Agent note`; `Outcome` is kept for resolved items.
- A failed load or refresh shows an alert with **Retry**. A failed refresh keeps the list on screen; a failed filter switch clears the previous filter's cards. Each filter has its own empty line, and **Open** and **All** add a **Start annotating** button.
- **Delete** sits apart from **Dismiss** at the end of the row with danger styling.
- The footer action, staging chip and mention buttons use the plugin's declared glyphs; bb drew the old `ChatFeedback` and `AtSign` names as its Zap fallback. The footer button is named **Annotate bb UI** and the command **Annotate bb UI (Agentation)**.
- Panel, drawer and staging-list controls are at least 44px on phones, with a gap between Send and Discard. The toolbar sits clear of the phone's home indicator.
- Settings help and the plugin description describe the current flow without AFS jargon.
- Annotations an agent acknowledged no longer return to staging when its turn ends or after a restart; only ones it never picked up do. An acknowledgement belongs to one assignment: staging an annotation again sets it back to pending, so the next thread's agent acknowledges it again. Deleting a thread returns everything assigned to it to staging. Mentioning an assigned annotation in another thread gives that thread its details without moving it; stage it again to move it. Agents are told, in the skill and in every sent batch, to acknowledge what they take on. Mention context no longer carries a `Status` line (agents read status with `bb agentation show`), and says whether the mention sends the annotation to the thread or only references one another thread holds or that is closed, so agents acknowledge only what was sent to them.
- Staged-annotation rows name a captured thread as `from <thread>` instead of `thread: <thread>`, so the label no longer reads as the assignee.
- **Discard all** in the composer's staged-annotation list discards the batch at once instead of asking for confirmation. Discarded feedback stays recoverable from the panel's Dismissed view.
- Update the vendored Agentation toolbar from 3.0.2 to 3.1.2: selection inside same-origin iframes and open shadow roots, keyboard and focus fixes, and Copy/Send keep feedback that changed or failed mid-operation. The toolbar now renders in a shadow root, so its styles no longer leak into bb and the `fill-current` icon workaround is gone. Upstream now ships the `inert` fixes this plugin patched in; the patch keeps only React 19 component detection.
- Expose the staged-annotation composer banner as a stable theme surface.
- Declare the CLI with the SDK's `defineCli`; `--help` works on every command and user errors carry a hint. Requires plugin SDK 0.4.104.
- Mark the RPC contract discoverable with per-method descriptions (`bb plugin rpc inspect agentation`).
- Remove annotation mentions from the composer when their annotations are sent or discarded, and refresh the banner after the draft is submitted.
- Map the app-overlay, browser-toolbar-action, and timeline-renderer plugin surfaces for annotations.
- Map bb 0.44's sidebar header and sidebar navigation slots, plus the diff, source-code, sidebar-footer, and provider-input slots, to their public SDK registrations.
- Name the sidebar row an annotation on bb's Navigation plugin points at, and the `navPanel` entry behind it.
- Record whether an annotated plugin ships with bb (bundled thread list, Navigation) or was installed, and where from.
- Show staged annotations in the new-thread composer. Pills mentioned there are assigned to the thread their first message creates and re-stage when its turn ends without the agent acknowledging them.
- Show the staged batch as a compact `N annotations` composer pill, modeled on the Codex app. Hover or click it for a numbered list with each annotation's element, location, and full comment, plus mention, send, and discard actions.
- Keep turn assignments across a restart or plugin safe mode while their thread is still mid-turn, instead of re-staging them.
- Reopen the toolbar's event stream when it closes for good (a plugin reload, a server restart, the tunnel's offline page) or goes silent past two heartbeats, instead of polling every 4 seconds until the page reloads. The healthy safety-net poll drops from 30 seconds to 5 minutes, toolbars skip pulls for other pages' changes, and an unchanged pull no longer carries the annotation list.
- The review panel, its header, and every staged-annotation banner share one request per change and skip changes that cannot affect them. Panel actions show their result at once instead of waiting for a refetch.

## [0.4.0](https://github.com/smsunarto/bb-plugins/compare/agentation/v0.3.0...agentation/v0.4.0) (2026-12-05)


### Features

* **agentation:** human labels for annotation targets and places ([3dc8119](https://github.com/smsunarto/bb-plugins/commit/3dc8119f06714d791c2be8159edca2205780b84d))
* **plugins:** adopt bb 0.50 slot and refetch APIs ([#230](https://github.com/smsunarto/bb-plugins/issues/230)) ([51611a8](https://github.com/smsunarto/bb-plugins/commit/51611a81dda2c6dedd93e620df512832c44a35eb))
* **plugins:** run phone plugin pages under the home indicator ([#255](https://github.com/smsunarto/bb-plugins/issues/255)) ([a4418d6](https://github.com/smsunarto/bb-plugins/commit/a4418d6d3f05ea2bad8cf49eb47b5c41bdf7f077))
* **ui:** publish the kit as the [@bb-plugins](https://github.com/bb-plugins) shadcn registry and migrate plugins to it ([#256](https://github.com/smsunarto/bb-plugins/issues/256)) ([6d3e671](https://github.com/smsunarto/bb-plugins/commit/6d3e671193b5aaea5406c22bdd1a8afb02249c2f))


### Bug Fixes

* **agentation,traces:** clear the baselined oxlint errors ([#237](https://github.com/smsunarto/bb-plugins/issues/237)) ([3002644](https://github.com/smsunarto/bb-plugins/commit/3002644ee783ee975e39efa7556923a58414288c))
* **agentation:** 44px phone targets in the staging list; toolbar clears the home indicator ([7832b34](https://github.com/smsunarto/bb-plugins/commit/7832b34e144a3cf0c2331ed58f6d6a1b0bff5c7b))
* **agentation:** acknowledged annotations stop reappearing after a turn ([#208](https://github.com/smsunarto/bb-plugins/issues/208)) ([b3a843f](https://github.com/smsunarto/bb-plugins/commit/b3a843fcd84eee627bfbeb561b845cc282cf4aed))
* **agentation:** declared glyphs instead of names bb draws as Zap ([633bdcd](https://github.com/smsunarto/bb-plugins/commit/633bdcd051c519cfa2b7b914a371c27330460483))
* **agentation:** review panel leads with the comment, retries errors, names its entry ([01120b1](https://github.com/smsunarto/bb-plugins/commit/01120b1f171e35aaf529861b26da249627e07d9c))
* **agentation:** stop an Escape that exits feedback mode from closing the page ([#181](https://github.com/smsunarto/bb-plugins/issues/181)) ([6853f26](https://github.com/smsunarto/bb-plugins/commit/6853f26cb90b84277b7a4b081d7a132e4fc70600))
* bb 0.51 small plugin fixes (vimium undo, genui paging, agentation rail, source-control, kitchen-sink) ([#388](https://github.com/smsunarto/bb-plugins/issues/388)) ([3e6226d](https://github.com/smsunarto/bb-plugins/commit/3e6226d7752a9c7a4abc146e207bcfd49f4a7056))
* **ci:** green main's Build and Test jobs ([#174](https://github.com/smsunarto/bb-plugins/issues/174)) ([3cb2e5d](https://github.com/smsunarto/bb-plugins/commit/3cb2e5dfd25fbf7ee5b62b8f34b0d6cb038f7289))
* **plugins:** Apple-style motion and digits in kitchen-sink, usage-bar, agentation and traces ([#364](https://github.com/smsunarto/bb-plugins/issues/364)) ([cba3237](https://github.com/smsunarto/bb-plugins/commit/cba32373bbe188ce7d4f1bd081a87070be1522c0))
* **plugins:** stamp bb's plugin-scope attribute on self-labeled plugin UI ([#190](https://github.com/smsunarto/bb-plugins/issues/190)) ([60268f6](https://github.com/smsunarto/bb-plugins/commit/60268f6423114bcae8c8f488209fe6575c428ece))
* **review:** tighten source-control patch parser, add agentation server/ to files, narrow monokai diff-header observer, and update stale docs ([404bed7](https://github.com/smsunarto/bb-plugins/commit/404bed713b8ad07210e143808f07a2844be4b79f))
* **ui:** keep useMediaQuery subscription stable per query ([#284](https://github.com/smsunarto/bb-plugins/issues/284)) ([0a8e140](https://github.com/smsunarto/bb-plugins/commit/0a8e140fb895697122ff76a320e04b739200365e))


### Performance Improvements

* **agentation:** read each slot role file once per annotation batch (BBP-98) ([#312](https://github.com/smsunarto/bb-plugins/issues/312)) ([41ae0e3](https://github.com/smsunarto/bb-plugins/commit/41ae0e3805a8adf32c205fdedefd9a09dd7e187d))
* **plugins:** fix live server hotspots, startup bundle/CSS bloat, and host reliability ([#281](https://github.com/smsunarto/bb-plugins/issues/281)) ([1b555ec](https://github.com/smsunarto/bb-plugins/commit/1b555ec3aba3dc8b271f3360d7ac14b45e8852c2))

## [0.3.0](https://github.com/smsunarto/bb-plugins/compare/agentation/v0.2.3...agentation/v0.3.0) (2026-09-15)

### Features

- **bb-kit:** support core and plugin dev workflows ([3e2ac94](https://github.com/smsunarto/bb-plugins/commit/3e2ac94a0408d6256f3ccc1e97c3f87858c25299))

### Bug Fixes

- **agentation:** hide inactive toolbar controls ([b87bfa8](https://github.com/smsunarto/bb-plugins/commit/b87bfa89104ada30ce97d856cb1b9937f60acb38))
- **ci:** repair icon, skill, lint, and packaging checks ([6c13374](https://github.com/smsunarto/bb-plugins/commit/6c133744736b2fd6bf4c55bce7e3cc2f9adecf40))
- **plugins:** support bb 0.41 ([f2418f4](https://github.com/smsunarto/bb-plugins/commit/f2418f4c42786a7f5c8fce13e6d075a38b8eab71))
- **tooling:** clear repository quality gates ([4155137](https://github.com/smsunarto/bb-plugins/commit/41551375c36ac22a83daef851e065a8cf9c33151))

## 0.2.3

### Patch Changes

- 3da36f5: Support bb 0.40. The engines floor moves to the tested bb release (`>=0.40.0 <1.0.0`) and the plugin is built against plugin SDK 0.4.21. Tool status labels move from the experimental field to the stable presentation API.
- 5f445aa: Enrich annotations with the exact public bb plugin UI surface and registration id that own the selected element, including component slots, composer contributions, and host-rendered plugin actions. Render source-oriented prompt guidance that points agents to the matching SDK registration in the plugin frontend. Keep the global React toolbar compatible with bb's foreign-DOM mutation guard.

## 0.2.2

### Patch Changes

- 1432728: Support bb 0.39. The engines range is no longer pinned to one minor: it now floors at the tested bb release and excludes only the next major (`>=0.39.0 <1.0.0`), so future bb minors load without a plugin update. Built against plugin SDK 0.4.8.

## 0.2.1

### Patch Changes

- 186c131: Make the release tag installable. Every import the server bundle pulls in at
  runtime is now a real `dependencies` entry, so `bb plugin install` from a git
  tag resolves it. The previous tags built only inside this workspace, where a
  hoisted `node_modules` supplied what the manifests had left out as devDependencies —
  a fresh checkout of the tag failed the build with `Could not resolve "zod"`.
- 186c131: Vendor the patched upstream instead of relying on a Bun patch. `patchedDependencies`
  is a workspace-install feature; a consumer installing the tag got the unpatched
  package. The modified copy now lives at `vendor/agentation` with its changes
  recorded in `vendor/agentation.patch` and its PolyForm Shield licence beside it.

## 0.2.0

### Minor Changes

- b3ed493: Require bb 0.38 and take the SDK types from the published `@get-bb/plugin-sdk`
  package. `engines.bb` is now `>=0.38.0 <0.39.0`, so an older bb no longer
  installs these plugins.

  Agent Proxy gains a `routingStrategy` setting (`round-robin`, `fill-first`, or
  `weighted-round-robin`) that it writes to the core `config.yaml`. Pick
  `fill-first` to keep several Claude OAuth accounts from rotating away the
  upstream prompt cache.

### Patch Changes

- 65ececd: Release the runtime, presentation, notification, theme, and thread workflow updates.
