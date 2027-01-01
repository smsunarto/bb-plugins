# @smsunarto/bb-plugin-agentation

## Unreleased

### Patch Changes

- The open toolbar no longer covers a composer's Send button or its action row. Where it would, it is drawn just above that composer, on phones, on desktop and with the on-screen keyboard open; a spot you dragged it to is kept, and used again once nothing is in the way. Its settings open on the side of it with more room, stay inside the window and scroll there.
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

## [0.4.0](https://github.com/smsunarto/bb-plugins/compare/agentation/v0.3.0...agentation/v0.4.0) (2027-01-01)


### Features

* **agentation:** send new feedback to a default thread automatically ([#584](https://github.com/smsunarto/bb-plugins/issues/584)) ([c3b4e03](https://github.com/smsunarto/bb-plugins/commit/c3b4e03087dcd7a4d63f519557b1e6ccc79cf183))


### Bug Fixes

* **agentation:** recover only open annotations still owned by the observed dispatch ([76bfc34](https://github.com/smsunarto/bb-plugins/commit/76bfc34b0fd95a76ef66bf1096dc9f44d8099730))
* **agentation:** ship split frontend chunks and enforce BB compatibility ([35f1751](https://github.com/smsunarto/bb-plugins/commit/35f1751d7af5a657ec537d92f9c21ef262d944a1))
* bring the forked plugins up to date with their upstreams ([#694](https://github.com/smsunarto/bb-plugins/issues/694)) ([d8b5287](https://github.com/smsunarto/bb-plugins/commit/d8b5287d9ebb50eb8c5c095c8906d8690e6cb574))
* **plugins:** merge invariant fixes across plugins and shared packages ([b5682ba](https://github.com/smsunarto/bb-plugins/commit/b5682ba218d1e6e2c2ad0bed1f0077b1d743de40))
* **plugins:** shimmer until data loads instead of showing a guess (BBP-207) ([#640](https://github.com/smsunarto/bb-plugins/issues/640)) ([8d42371](https://github.com/smsunarto/bb-plugins/commit/8d42371bd1f4f8e7ad1df82ce8df715e418133d1))
* **t3-composer,kitchen-sink,agentation:** five design problems found in Paper ([#686](https://github.com/smsunarto/bb-plugins/issues/686)) ([80adc78](https://github.com/smsunarto/bb-plugins/commit/80adc7887cdf3006287574e69d51aed42ecc3737))
* **ui:** stabilize mobile layouts and touch controls across plugins ([#540](https://github.com/smsunarto/bb-plugins/issues/540)) ([3fea717](https://github.com/smsunarto/bb-plugins/commit/3fea717b73e17c714226c1fdae15ffd912a26c0e))


### Performance Improvements

* **agentation:** defer annotation tools and trim idle staging traffic ([1c006e9](https://github.com/smsunarto/bb-plugins/commit/1c006e920e3711afb7803dbebabc6f7dcc79b9c9))
* **plugins:** reduce startup JavaScript, idle work and editor overhead ([97484c3](https://github.com/smsunarto/bb-plugins/commit/97484c333efadfea5e4f88c837e10252171a3068))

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
