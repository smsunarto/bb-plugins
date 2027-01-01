---
name: better-icons
description: Finds SVG artwork in Iconify's icon libraries with the better-icons CLI. Use when adding or replacing a plugin's icon and logo assets.
---

# Better Icons

Find the artwork for a plugin's `icon.svg`, `logo.svg` and `logo-dark.svg`. For an icon inside plugin UI, use `Icon` from `@bb-plugins/ui/icon` instead.

1. Search Lucide, which the other plugin icons come from:

   ```bash
   bunx better-icons search anchor --prefix lucide --limit 10
   ```

2. Print the one you picked:

   ```bash
   bunx better-icons get lucide:anchor
   ```

3. Copy the shapes inside its `<g>` into the plugin's `customIcons` entry in [plugin-icons.ts](../../../scripts/plugin-icons.ts). Leave out `fill` and `stroke` attributes, because the script sets the color and the 1.5px stroke.
4. Run `vp run icons` to write the three files, then `vp run icons:check`.

Done when the check passes and you have looked at the new `icon.svg`.
