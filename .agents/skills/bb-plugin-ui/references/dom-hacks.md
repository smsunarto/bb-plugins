# DOM hacks

A DOM hack changes or restyles DOM that bb rendered, such as adding an icon to a button whose slot takes only a label, or hiding a bb control with CSS. Use one only after checking that no SDK slot, prop, or component covers the need. State the hack and the bb DOM it depends on in the handoff.

- **Content script:** install it with `app.contentScripts.register`, never from a slot component, a `useData` hook, or module scope. bb mounts it once per window and keeps the plugin's stylesheet attached only while it runs. Read `plugins/source-control/src/app/pr-links.ts` for the reference layout.
- **Cleanup:** stop on the context's `signal` and return a disposer that disconnects observers and removes every node, attribute, and listener the script added.
- **Selectors:** anchor on bb's `data-*` attributes or roles, not on generated class names. Mark injected nodes with a plugin-prefixed `data-*` attribute so a pass can find and remove them.
- **Observer cost:** make at most one whole-document query, at mount. After that, inspect only each mutation record's target and added nodes, and observe the narrowest record types the hack needs. A timeline that streams text must not trigger document-wide work.
- **No forced layout:** read no geometry in a mutation callback. Batch any writes that need it into one animation frame.
- **Idempotent:** React may replace the decorated node's children at any render. A pass must leave one copy of the decoration however often it runs, and must not fight React by rewriting nodes React owns.
- **CSS first:** when a rule alone can do it, restyle with CSS and add no observer. Script is for what CSS cannot reach, such as picking an element by its text or adding a node.
- **CSS placement:** append one `<style>` from the content script, marked with a plugin-prefixed `data-*` attribute, and remove it in the disposer. Keep these rules out of the plugin's `app.css`, which is scoped to the plugin's own roots. Theme-wide restyling belongs in `plugins/monokai`.
- **CSS selectors:** end every selector in a class, tag, or attribute, per [Rendering cost](../SKILL.md#rendering-cost). Keep the rule count small, anchor `:has()` on a nearby element rather than a page-level ancestor, and use `!important` only where bb's own rule would otherwise win.
- **Accessibility:** hide decorative nodes with `aria-hidden` and leave the element's accessible name unchanged.
- **Verification:** test mount, a late-mounted target, a re-rendered target, and disposal. In the browser, confirm the decoration survives a thread switch and a plugin reload, and that disabling the plugin removes it.
