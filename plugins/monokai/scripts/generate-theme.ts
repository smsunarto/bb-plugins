import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { type CodeThemeRule, readCodeThemeRules } from "./code-theme-rules";

function withAlpha(color: string, alpha: number): string {
  return `${color}${alpha.toString(16).padStart(2, "0")}`;
}

const palette = {
  ground: {
    chrome: "#181818",
    content: "#181818",
  },
  text: {
    ink: "#e3e3dd",
    comment: "#beb899",
  },
  accent: "#88c0d0",
  feedback: {
    error: "#e34671",
    warning: "#f1b467",
    success: "#3fa266",
    info: "#6796e6",
    debug: "#b267e6",
  },
  code: {
    keyword: "#fe5d86",
    entity: "#9ddd54",
    string: "#f7d05c",
    type: "#51dae9",
    constant: "#a895fe",
    // Values passed into scope. The bb chrome has no parameter role, so this
    // hue reaches only the code theme — it is here because CONTRACT.md owns it,
    // not because a CSS token spends it.
    parameter: "#ff8342",
  },
  depth: {
    blue: "#3093f4",
    magenta: "#c860cf",
    gold: "#b28b11",
    teal: "#04a891",
    violet: "#8a6ae6",
  },
  contentTint: {
    comment: "#7c7865",
    white: "#adada9",
    blue: "#7cacfe",
    purple: "#bdb2fe",
    cyan: "#75f0ff",
  },
  // Machine identity: six hues no status glyph uses, blue through cyan plus
  // pink, told apart by lightness where hues sit close. No pair falls under
  // 0.15 in OKLab, and each clears 3:1 on the selected sidebar row.
  identity: {
    blue: "#2987f8",
    cyan: "#07c3de",
    mint: "#6dfee5",
    pink: "#fd7ec8",
    lavender: "#aaa0fb",
    orchid: "#fec4ff",
  },
  // The UI shell: Capy's dark neutrals (capy.ai, sampled 2026-11-12 from its
  // oklch tokens). Frame, sidebars, panes, chrome text, and the neutral layers
  // over them use these; code, terminal, and every hue above stay Monokai.
  shell: {
    frame: "#09090a", // Capy --bg: window frame and sidebars
    panel: "#121213", // Capy --panel: the inset page
    ink: "#ebebec", // Capy --fg
    secondary: "#99999a", // Capy --muted-foreground-1
    halftone: "#566a9e", // Capy --shader-ink: the New thread dither
    // Elevation falls in black: a shadow in any ground of this ramp would read
    // lighter than the panel it lands on.
    shadow: "#000000",
  },
} as const satisfies Record<string, unknown>;

// One neutral ladder for the whole shell. Solid fallbacks composite these
// same layers only where a surface must occlude unrelated scrolling content.
const layers = {
  subtle: withAlpha(palette.shell.ink, 0x0a), // 4%: card / field
  control: withAlpha(palette.shell.ink, 0x0f), // 6%: user surface / secondary
  hover: withAlpha(palette.shell.ink, 0x14), // 8%: hover / inline code / seam
  selected: withAlpha(palette.shell.ink, 0x24), // 14%: action / selection
  active: withAlpha(palette.shell.ink, 0x33), // 20%: active / open ghost / strong edge
  pressed: withAlpha(palette.shell.ink, 0x47), // 28%: pressed, one step past a 20% hover or open state
  edge: withAlpha(palette.shell.ink, 0x1f), // 12%: control / pane edge
} as const;

// Every rendered color is named by role here. The CSS template refers to these
// names, never to palette hexes, so a palette change starts and ends in code.
// Alpha variants derive from their base role; the byte is explicit because its
// opacity is part of the role.
export const roleValues = {
  "ground.chrome": palette.ground.chrome,
  "ground.content": palette.ground.content,
  "shell.frame": palette.shell.frame,
  "shell.panel": palette.shell.panel,
  "shell.panelScrim": withAlpha(palette.shell.panel, 0xeb),
  "shell.ink": palette.shell.ink,
  "shell.ink08": withAlpha(palette.shell.ink, 0x14),
  "shell.ink30": withAlpha(palette.shell.ink, 0x4d),
  "shell.ink45": withAlpha(palette.shell.ink, 0x73),
  "shell.ink55": withAlpha(palette.shell.ink, 0x8c),
  "shell.secondary": palette.shell.secondary,
  "shell.halftone": palette.shell.halftone,
  "shell.halftone40": withAlpha(palette.shell.halftone, 0x66),
  "shell.halftone70": withAlpha(palette.shell.halftone, 0xb3),
  // Floating surfaces cast a tight 30% contact shadow plus a wide, soft key
  // shadow that deepens with the surface's size.
  "shadow.contact": withAlpha(palette.shell.shadow, 0x4d),
  "shadow.key40": withAlpha(palette.shell.shadow, 0x66),
  "shadow.key45": withAlpha(palette.shell.shadow, 0x73),
  "shadow.key50": withAlpha(palette.shell.shadow, 0x80),
  "shadow.key55": withAlpha(palette.shell.shadow, 0x8c),
  "solid.recessed": flatten(layers.subtle, palette.shell.panel),
  "solid.raised": flatten(layers.control, palette.shell.panel),
  // The composer's edge: 18% ink flattened on the page, drawn 0.5px wide. Every
  // border, field, and sidebar edge takes it, so stacked edges meet without a
  // bright overlap and each line reads as the composer's hairline.
  "solid.hairline": flatten(withAlpha(palette.shell.ink, 0x2e), palette.shell.panel),
  // Pierre mixes the diff selection target into a line at 25% (40% in the
  // gutter) in lab. These opaque targets land that mix on the 14% selected
  // layer over the content ground.
  "solid.diffSelectionTarget": flatten(withAlpha(palette.text.ink, 0xa4), palette.ground.content),
  "solid.diffSelectionNumberTarget": flatten(
    withAlpha(palette.text.ink, 0x62),
    palette.ground.content,
  ),
  "layer.subtle": layers.subtle,
  "layer.control": layers.control,
  "layer.hover": layers.hover,
  "layer.selected": layers.selected,
  "layer.active": layers.active,
  "layer.pressed": layers.pressed,
  "layer.edge": layers.edge,
  // bb lifts a hovered or open desktop Send segment with 15% of --background.
  // At this alpha that 15% lands the segment on the 20% active layer over the
  // wrapper's 14% fill, the same step compact Send hovers to.
  "layer.sendSegmentLift": withAlpha(palette.shell.ink, 0x74),
  "text.ink": palette.text.ink,
  "text.ink07": withAlpha(palette.text.ink, 0x11),
  "text.ink17": withAlpha(palette.text.ink, 0x2c),
  "text.ink25": withAlpha(palette.text.ink, 0x40),
  "text.ink30": withAlpha(palette.text.ink, 0x4d),
  "text.ink55": withAlpha(palette.text.ink, 0x8c),
  "text.ink74": withAlpha(palette.text.ink, 0xbd),
  "text.comment60": withAlpha(palette.text.comment, 0x99),
  "text.commentOpaque": flatten(withAlpha(palette.text.comment, 0x99), palette.ground.content),
  "accent.base": palette.accent,
  "accent.hoverSurface": withAlpha(palette.accent, 0x26),
  "accent.match": withAlpha(palette.accent, 0x44),
  "feedback.error": palette.feedback.error,
  "feedback.error08": withAlpha(palette.feedback.error, 0x14),
  // Error text on its own tint: the error hue lifted 25% toward shell ink, so
  // a failure title or count on the destructive surface clears 4.5:1.
  "feedback.errorText": flatten(withAlpha(palette.shell.ink, 0x40), palette.feedback.error),
  "feedback.error27": withAlpha(palette.feedback.error, 0x44),
  "feedback.error30": withAlpha(palette.feedback.error, 0x4d),
  "feedback.warning": palette.feedback.warning,
  "feedback.warning12": withAlpha(palette.feedback.warning, 0x1f),
  "feedback.success": palette.feedback.success,
  "feedback.success27": withAlpha(palette.feedback.success, 0x44),
  "feedback.info": palette.feedback.info,
  "feedback.debug": palette.feedback.debug,
  "code.keyword": palette.code.keyword,
  "code.keyword60": withAlpha(palette.code.keyword, 0x99),
  "code.entity": palette.code.entity,
  "code.string": palette.code.string,
  // Inline code: string yellow softened toward ink, not toward the ground,
  // so it stays bright instead of turning muddy.
  "code.stringSoft": flatten(withAlpha(palette.code.string, 0x8c), palette.text.ink),
  "code.type": palette.code.type,
  "code.constant": palette.code.constant,
  "code.constant63": withAlpha(palette.code.constant, 0xa0),
  "code.parameter": palette.code.parameter,
  "depth.blue": palette.depth.blue,
  "depth.magenta": palette.depth.magenta,
  "depth.gold": palette.depth.gold,
  "depth.teal": palette.depth.teal,
  "depth.violet": palette.depth.violet,
  "content.comment": palette.contentTint.comment,
  "content.white": palette.contentTint.white,
  "content.blue": palette.contentTint.blue,
  "content.purple": palette.contentTint.purple,
  "content.cyan": palette.contentTint.cyan,
  "identity.blue": palette.identity.blue,
  "identity.cyan": palette.identity.cyan,
  "identity.mint": palette.identity.mint,
  "identity.pink": palette.identity.pink,
  "identity.lavender": palette.identity.lavender,
  "identity.orchid": palette.identity.orchid,
} as const satisfies Record<string, string>;

interface CssRule {
  selectors: string[];
  declarations: Map<string, string>;
}

const themePath = fileURLToPath(new URL("../themes/bb-monokai.css", import.meta.url));
const codeThemePath = fileURLToPath(new URL("../themes/bb-monokai-code.json", import.meta.url));
const palettePreviewPath = fileURLToPath(new URL("../docs/media/palette.svg", import.meta.url));

// Documentation is generated from the same registry as the shipped theme.
// SVG paints the real alpha colors over the content ground.
export function renderPalettePreview(): string {
  const rows = [
    [
      "Opaque grounds",
      [
        ["Shell frame", "shell.frame"],
        ["Shell panel", "shell.panel"],
        ["Chrome / code", "ground.content"],
        ["Popover / recessed", "solid.recessed"],
        ["Raised solid", "solid.raised"],
        ["Hairline edge", "solid.hairline"],
      ],
    ],
    [
      "Relative layers",
      [
        ["Card / field 4%", "layer.subtle"],
        ["User / control 6%", "layer.control"],
        ["Hover / code 8%", "layer.hover"],
        ["Selected 14%", "layer.selected"],
        ["Active 20%", "layer.active"],
        ["Pressed 28%", "layer.pressed"],
      ],
    ],
    [
      "Accent and feedback",
      [
        ["Accent", "accent.base"],
        ["Success", "feedback.success"],
        ["Warning", "feedback.warning"],
        ["Danger", "feedback.error"],
        ["Ink", "text.ink"],
      ],
    ],
  ] as const;
  // 24px margins around the widest row of 148px swatches on a 164px pitch.
  const width = 24 * 2 + Math.max(...rows.map(([, entries]) => entries.length)) * 164 - 16;
  const swatches = rows
    .map(([title, entries], row) => {
      const top = 30 + row * 124;
      return (
        `<text class="heading" x="24" y="${top}">${title}</text>\n` +
        entries
          .map(([label, role], index) => {
            const x = 24 + index * 164;
            return `<rect x="${x}" y="${top + 14}" width="148" height="48" rx="6" fill="${roleValues[role]}"/>
<text class="label" x="${x}" y="${top + 83}">${label}</text>`;
          })
          .join("\n")
      );
    })
    .join("\n");
  return `<!-- GENERATED by scripts/generate-theme.ts. -->
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="376" viewBox="0 0 ${width} 376" role="img" aria-label="Monokai opaque grounds, relative alpha layers, and accent and feedback colors">
<style>.heading{font:600 13px system-ui;fill:${palette.text.ink}}.label{font:12px system-ui;fill:${roleValues["text.ink74"]}}</style>
<rect width="${width}" height="376" rx="10" fill="${palette.ground.content}"/>
${swatches}
</svg>\n`;
}

// bb registers the shipped file under its own name, so this one is only what a
// reader sees in a stack trace. It stays distinct from the CSS theme's name so
// the two cannot be confused in a log line.
const CODE_THEME_NAME = "bb Monokai Code";

// Roles a syntax token may spend. Narrower than the chrome registry on purpose:
// the code hues carry kind, the ink ladder and comment tint carry the text
// tiers, feedback marks invalid and log levels, and the content ground is the
// one legal background. The accent, the control colors and the ANSI content
// tints are chrome-only — a token wearing one would claim a meaning it does not
// have.
export const tokenRoles = new Set<keyof typeof roleValues>([
  "text.ink",
  "text.ink55",
  "text.ink30",
  "text.comment60",
  "text.commentOpaque",
  "code.keyword",
  "code.keyword60",
  "code.entity",
  "code.string",
  "code.type",
  "code.constant",
  "code.constant63",
  "code.parameter",
  "feedback.error",
  "feedback.warning",
  "feedback.info",
  "feedback.debug",
  "ground.content",
]);

const allowedBases = new Set(
  Object.values(roleValues).map((color) => color.slice(1, 7).toLowerCase()),
);

const TOKENS_START =
  "/* @monokai-tokens:start — GENERATED by scripts/generate-theme.ts. Do not edit between markers. */";
const TOKENS_END = "/* @monokai-tokens:end */";

export function renderTokensBlock(): string {
  const declarations = Object.entries(darkTokenEntries)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
  return `${TOKENS_START}\n.dark {\n${declarations}\n}\n${TOKENS_END}`;
}

export function renderTheme(source: string): string {
  const start = source.indexOf("/* @monokai-tokens:start");
  const end = source.indexOf(TOKENS_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("Theme CSS is missing @monokai-tokens start/end markers.");
  }
  const before = source.slice(0, start);
  const after = source.slice(end + TOKENS_END.length);
  const authored = `${before}\n${after}`;
  const renderedHexes = [...stripComments(authored).matchAll(/#[0-9a-fA-F]{3,8}\b/g)];
  if (renderedHexes.length > 0) {
    throw new Error(
      `Theme CSS contains rendered hex(es) outside @monokai-tokens: ${[...new Set(renderedHexes.map((match) => match[0]))].join(", ")}. Use CSS custom properties from .dark.`,
    );
  }
  const unresolved = authored.match(/\{\{[^\n{}]+\}\}/g);
  if (unresolved !== null) {
    throw new Error(`Theme CSS contains unresolved placeholder(s): ${unresolved.join(", ")}`);
  }
  return `${before}${renderTokensBlock()}${after}`;
}

interface CodeThemeSettings {
  foreground?: string;
  background?: string;
  fontStyle?: string;
}

export interface CodeTheme {
  name: string;
  type: "dark";
  colors: Record<string, string>;
  tokenColors: Array<{ scope: string[]; settings: CodeThemeSettings }>;
}

function tokenColor(role: string, scope: readonly string[], violations: string[]): string {
  if (!tokenRoles.has(role as keyof typeof roleValues)) {
    violations.push(`${scope[0] ?? "(no scope)"}: ${role} is not a token role`);
    return "#000000";
  }
  return roleValues[role as keyof typeof roleValues];
}

// Renders the vendored scope map against the palette. bb hands the result to
// Shiki, which reads `colors` for the default pair and `tokenColors` for the
// rest; there is no language server behind a diff, so the editor theme's
// semantic layer has nothing to resolve here and is left out.
export function renderCodeTheme(rules: readonly CodeThemeRule[]): CodeTheme {
  const violations: string[] = [];
  const tokenColors = rules.map((rule) => {
    if (rule.scope.length === 0) {
      violations.push("a rule carries no scope");
    }
    const settings: CodeThemeSettings = {};
    if (rule.foreground !== undefined) {
      settings.foreground = tokenColor(rule.foreground, rule.scope, violations);
    }
    if (rule.background !== undefined) {
      settings.background = tokenColor(rule.background, rule.scope, violations);
    }
    if (rule.fontStyle !== undefined) {
      settings.fontStyle = rule.fontStyle;
    }
    if (Object.keys(settings).length === 0) {
      violations.push(`${rule.scope[0] ?? "(no scope)"}: a rule with no settings`);
    }
    return { scope: rule.scope, settings };
  });
  if (violations.length > 0) {
    throw new Error(
      `bb Monokai code theme audit failed — ${violations.length} violation(s):\n  ${violations.join("\n  ")}`,
    );
  }
  return {
    name: CODE_THEME_NAME,
    type: "dark",
    colors: {
      "editor.background": roleValues["ground.content"],
      "editor.foreground": roleValues["text.ink"],
      "editorBracketHighlight.foreground1": roleValues["text.ink"],
      "editorBracketHighlight.foreground2": roleValues["depth.blue"],
      "editorBracketHighlight.foreground3": roleValues["depth.magenta"],
      "editorBracketHighlight.foreground4": roleValues["depth.gold"],
      "editorBracketHighlight.foreground5": roleValues["depth.teal"],
      "editorBracketHighlight.foreground6": roleValues["depth.violet"],
      "editorBracketHighlight.unexpectedBracket.foreground": roleValues["feedback.error"],
      "editorBracketPairGuide.background1": roleValues["text.ink07"],
      "editorBracketPairGuide.background2": roleValues["text.ink07"],
      "editorBracketPairGuide.background3": roleValues["text.ink07"],
      "editorBracketPairGuide.background4": roleValues["text.ink07"],
      "editorBracketPairGuide.background5": roleValues["text.ink07"],
      "editorBracketPairGuide.background6": roleValues["text.ink07"],
      "editorBracketPairGuide.activeBackground1": roleValues["text.ink17"],
      "editorBracketPairGuide.activeBackground2": roleValues["text.ink17"],
      "editorBracketPairGuide.activeBackground3": roleValues["text.ink17"],
      "editorBracketPairGuide.activeBackground4": roleValues["text.ink17"],
      "editorBracketPairGuide.activeBackground5": roleValues["text.ink17"],
      "editorBracketPairGuide.activeBackground6": roleValues["text.ink17"],
    },
    tokenColors,
  };
}

function stripComments(source: string): string {
  // Preserve newlines so diagnostics still point at the source line. Comments
  // may name foreign upstream defaults; only rendered declarations are audited.
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
}

// Selectors keep their case: attribute values such as aria-label match
// case-sensitively. Values fold case so hexes compare in one spelling.
function collapse(selector: string): string {
  return selector.trim().replace(/\s+/g, " ");
}

function normalize(value: string): string {
  return collapse(value).toLowerCase();
}

function requiredAt<T>(values: readonly T[], index: number, label: string): T {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`${label}: missing item ${index}`);
  }
  return value;
}

function parseRules(source: string, violations: string[]): CssRule[] {
  const rules: CssRule[] = [];
  const rulePattern = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of source.matchAll(rulePattern)) {
    const selectors = requiredAt(match, 1, "CSS rule");
    const body = requiredAt(match, 2, collapse(selectors));
    const declarations = new Map<string, string>();
    const declarationPattern = /([\w-]+)\s*:\s*([^;{}]+);/g;
    for (const declaration of body.matchAll(declarationPattern)) {
      const name = requiredAt(declaration, 1, `${collapse(selectors)} declaration`).trim();
      if (declarations.has(name)) {
        violations.push(`${collapse(selectors)}: duplicate ${name}`);
      }
      declarations.set(
        name,
        normalize(requiredAt(declaration, 2, `${collapse(selectors)} ${name}`)),
      );
    }
    rules.push({
      selectors: selectors.split(",").map(collapse),
      declarations,
    });
  }
  return rules;
}

function colorBase(color: string): string | null {
  const match = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(color.toLowerCase());
  return match?.[1] ?? null;
}

function declarationMap(entries: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(entries).map(([name, value]) => [name, normalize(value)]));
}

function indexed(prefix: string, values: readonly string[]): Record<string, string> {
  return Object.fromEntries(values.map((value, index) => [`${prefix}${index}`, value]));
}

const ansi = [
  palette.ground.chrome,
  palette.feedback.error,
  palette.feedback.success,
  palette.feedback.warning,
  palette.feedback.info,
  palette.code.constant,
  palette.code.type,
  palette.contentTint.white,
  palette.contentTint.comment,
  palette.code.keyword,
  palette.code.entity,
  palette.code.string,
  palette.contentTint.blue,
  palette.contentTint.purple,
  palette.contentTint.cyan,
  palette.text.ink,
] as const;

const ansiForegrounds = [
  palette.text.ink,
  ...Array.from({ length: 15 }, () => palette.ground.chrome),
] as const;

// This registry is the bb adapter's role mapping. A CSS custom property that
// appears in the root .dark rule must be registered here, so adding a bb token
// cannot silently inherit an upstream color or borrow a legal color for the
// wrong role.
const darkTokenEntries: Record<string, string> = {
  "--bb-monokai-active": "1",
  // Pressed controls screen the active layer over their fill, so a press only lightens.
  "--bb-monokai-press-blend": "screen",
  "--bb-monokai-ground-content": palette.ground.content,
  "--bb-monokai-shell-panel": palette.shell.panel,
  "--bb-monokai-code-ink": palette.text.ink,
  "--bb-monokai-code-comment": roleValues["text.comment60"],
  "--bb-monokai-code-keyword": palette.code.keyword,
  "--bb-monokai-code-string": palette.code.string,
  "--bb-monokai-code-string-soft": roleValues["code.stringSoft"],
  "--bb-monokai-code-type": palette.code.type,
  "--bb-monokai-code-constant": palette.code.constant,
  "--bb-monokai-code-entity": palette.code.entity,
  "--bb-monokai-halftone-40": roleValues["shell.halftone40"],
  "--bb-monokai-halftone-70": roleValues["shell.halftone70"],
  "--bb-monokai-send-segment-lift": roleValues["layer.sendSegmentLift"],
  "--bb-monokai-accent-match": roleValues["accent.match"],
  "--canvas": palette.shell.panel,
  "--ink": palette.shell.ink,
  "--background": palette.shell.panel,
  "--card": roleValues["layer.subtle"],
  "--popover": roleValues["solid.recessed"],
  "--secondary": roleValues["layer.control"],
  "--accent": roleValues["layer.hover"],
  "--muted": roleValues["layer.selected"],
  "--input": roleValues["solid.hairline"],
  "--control-background": roleValues["layer.subtle"],
  "--control-primary": roleValues["layer.selected"],
  "--control-primary-hover": roleValues["layer.active"],
  // A touch press steps one layer past its control's hover or open state.
  "--control-primary-active": roleValues["layer.pressed"],
  // Open or toggled-on outlines rest at 14%. Popovers and menus remap
  // --state-active to the hover layer; this press keeps 20% inside them.
  "--control-outline-active": roleValues["layer.active"],
  // Closed ghosts and role-less outlines hover at 8%.
  "--control-quiet-active": roleValues["layer.selected"],
  // Open ghosts rest at --state-active: 20% here, 8% in popovers and menus.
  "--control-ghost-open-active": roleValues["layer.pressed"],
  "--control-primary-foreground": "var(--foreground)",
  "--surface-recessed": roleValues["layer.subtle"],
  "--surface-recessed-solid": roleValues["solid.recessed"],
  "--surface-recessed-soft-solid": roleValues["solid.recessed"],
  "--surface-raised": roleValues["layer.control"],
  "--surface-raised-solid": roleValues["solid.raised"],
  "--surface-scrim": roleValues["shell.panelScrim"],
  // bb's elevation ramp, rebuilt soft: menu < popover < toast < dialog and
  // palette < sheet. Its own dark ramp is a hard 2px line plus a 4px blur at
  // every tier, which reads as flat on this panel. --shadow-sm and below stay
  // bb's: small chips and buttons use them.
  "--shadow-md": `0 1px 2px ${roleValues["shadow.contact"]}, 0 4px 12px -2px ${roleValues["shadow.key40"]}`,
  // Popovers sit one step above menus and below toasts. bb has no token
  // between --shadow-md and --shadow-lg, so the theme names this one.
  "--bb-monokai-shadow-popover": `0 1px 3px ${roleValues["shadow.contact"]}, 0 6px 18px -3px ${roleValues["shadow.key40"]}`,
  "--shadow-lg": `0 1px 3px ${roleValues["shadow.contact"]}, 0 8px 24px -4px ${roleValues["shadow.key45"]}`,
  "--shadow-xl": `0 2px 6px ${roleValues["shadow.contact"]}, 0 16px 40px -8px ${roleValues["shadow.key50"]}`,
  "--shadow-2xl": `0 4px 12px ${roleValues["shadow.contact"]}, 0 24px 64px -12px ${roleValues["shadow.key55"]}`,
  "--agent-surface-background": roleValues["layer.control"],
  "--state-hover": roleValues["layer.hover"],
  "--state-active": roleValues["layer.active"],
  "--surface-selected": roleValues["layer.selected"],
  "--surface-selected-border": roleValues["layer.active"],
  "--border-seam": roleValues["layer.subtle"],
  "--border-seam-vertical": "var(--border-seam)",
  "--border": roleValues["solid.hairline"],
  "--hairline-width": "0.5px",
  "--hairline-ring-width": "var(--monokai-device-pixel, 1px)",
  "--border-hairline": roleValues["solid.hairline"],
  "--foreground": palette.shell.ink,
  "--muted-foreground": palette.shell.secondary,
  "--readback-foreground": roleValues["shell.ink55"],
  // Labels, hints, placeholders, and timestamps read at the readback tier;
  // the 30% tier stays for decoration (rules and edges) that carries no text.
  "--subtle-foreground": roleValues["shell.ink55"],
  "--bb-monokai-faint": roleValues["shell.ink30"],
  // The contract's normal-white gray (#ADADA9): opaque, so it holds on tinted fills.
  "--tertiary-foreground": palette.contentTint.white,
  "--info": palette.feedback.info,
  "--accent-foreground": palette.shell.ink,
  "--secondary-foreground": palette.shell.ink,
  "--primary": palette.accent,
  "--primary-foreground": palette.ground.chrome,
  "--timeline-accent": palette.accent,
  "--file-accent": palette.accent,
  // Focus clears the 3:1 non-text floor on every shell ground and layer.
  "--ring": roleValues["shell.ink45"],
  "--sidebar-ring": roleValues["shell.ink45"],
  "--sidebar-search-match": roleValues["accent.match"],
  "--destructive": palette.feedback.error,
  "--destructive-foreground": palette.ground.chrome,
  "--destructive-text": roleValues["feedback.errorText"],
  "--warning": palette.feedback.warning,
  "--warning-text": palette.feedback.warning,
  "--attention": palette.feedback.warning,
  "--success": palette.feedback.success,
  "--success-foreground": palette.feedback.success,
  "--diff-added": palette.feedback.success,
  "--diff-removed": palette.feedback.error,
  "--pr-merged": palette.feedback.debug,
  "--surface-destructive": roleValues["feedback.error08"],
  "--surface-destructive-border": roleValues["feedback.error30"],
  "--surface-attention": roleValues["feedback.warning12"],
  "--terminal-background": palette.ground.chrome,
  "--terminal-font-family": '"BerkeleyMono Nerd Font Mono", "Berkeley Mono", monospace',
  "--font-terminal": "var(--terminal-font-family)",
  "--terminal-font-size": "13",
  "--terminal-line-height": "1.4",
  "--agent-fluid-size": "max(calc(12.5px + 0.1vw), var(--text-sm))",
  "--sidebar": palette.shell.frame,
  "--sidebar-foreground": palette.shell.secondary,
  "--sidebar-accent": roleValues["layer.hover"],
  "--sidebar-accent-foreground": palette.shell.ink,
  "--sidebar-border": roleValues["solid.hairline"],
  "--machine-1": palette.identity.blue,
  "--machine-2": palette.identity.cyan,
  "--machine-3": palette.identity.mint,
  "--machine-4": palette.identity.pink,
  "--machine-5": palette.identity.lavender,
  "--machine-6": palette.identity.orchid,
  "--pill-surface": `linear-gradient(to bottom, ${roleValues["layer.control"]}, ${roleValues["layer.control"]})`,
  "--pill-surface-border": roleValues["layer.edge"],
  "--pill-foreground": palette.shell.ink,
  "--pill-icon": palette.shell.secondary,
  "--pill-surface-selected": `linear-gradient(to bottom, ${roleValues["layer.selected"]}, ${roleValues["layer.selected"]})`,
  "--pill-surface-selected-border": roleValues["layer.active"],
  ...indexed("--ansi-", ansi),
  ...indexed("--ansi-bg-fg-", ansiForegrounds),
  "--diffs-addition-color-override": palette.feedback.success,
  "--diffs-deletion-color-override": palette.feedback.error,
  "--diffs-modified-color-override": palette.feedback.warning,
  "--diffs-bg-context-override": palette.ground.content,
  "--diffs-bg-context-gutter-override": palette.ground.content,
  "--diffs-bg-buffer-override": palette.ground.content,
  "--diffs-bg-separator-override": roleValues["layer.control"],
  "--diffs-bg-addition-emphasis-override": roleValues["feedback.success27"],
  "--diffs-bg-deletion-emphasis-override": roleValues["feedback.error27"],
  "--diffs-bg-hover-override": palette.text.ink,
  "--diffs-bg-selection-override": roleValues["solid.diffSelectionTarget"],
  "--diffs-bg-addition-number-override": palette.ground.content,
  "--diffs-bg-deletion-number-override": palette.ground.content,
  "--diffs-bg-selection-number-override": roleValues["solid.diffSelectionNumberTarget"],
  "--diffs-fg-number-override": roleValues["text.ink55"],
  "--diffs-fg-number-addition-override": palette.feedback.success,
  "--diffs-fg-number-deletion-override": palette.feedback.error,
  "--diffs-fg-conflict-marker-override": palette.feedback.warning,
  "--trees-status-added-override": palette.feedback.success,
  "--trees-status-untracked-override": palette.feedback.success,
  "--trees-status-renamed-override": palette.feedback.success,
  "--trees-status-modified-override": palette.feedback.warning,
  "--trees-status-deleted-override": palette.feedback.error,
  "--trees-status-ignored-override": roleValues["shell.ink30"],
  "--trees-input-bg-override": roleValues["layer.subtle"],
  "--trees-accent-override": palette.accent,
  "--trees-indent-guide-bg-override": roleValues["layer.edge"],
  "--trees-fg-muted-override": roleValues["shell.ink55"],
  "--trees-focus-ring-color-override": roleValues["shell.ink45"],
  "--trees-file-icon-color": roleValues["shell.ink55"],
  "--trees-file-icon-vermilion": roleValues["shell.ink55"],
  "--trees-file-icon-cyan": roleValues["shell.ink55"],
};

const darkExpected = declarationMap(darkTokenEntries);

const requiredRules: Array<{
  selector: string;
  declarations: Record<string, string>;
}> = [
  {
    selector: ".dark .bg-popover",
    declarations: {
      "--state-active": "var(--state-hover)",
      "--control-ghost-open-active": "var(--surface-selected)",
    },
  },
  {
    selector: '.dark [role="menu"]',
    declarations: {
      "--state-active": "var(--state-hover)",
      "--control-ghost-open-active": "var(--surface-selected)",
    },
  },
  {
    selector: ".dark .smart-embed",
    declarations: { "background-clip": "padding-box", "box-shadow": "none" },
  },
  {
    selector: ".dark .bg-popover > .shrink-0.border-b.px-1\\.5.py-1",
    declarations: { "background-color": "transparent", "border-bottom-width": "0" },
  },
  {
    selector: ".dark [data-radix-popper-content-wrapper] > [data-side]",
    declarations: { "transform-origin": "var(--radix-popper-transform-origin)" },
  },
  {
    selector: '.dark [data-sidebar="panel"]',
    declarations: { "border-color": "var(--sidebar-border)" },
  },
  {
    selector: ".dark #thread-detail-secondary-panel > aside",
    declarations: { "border-color": "transparent" },
  },
  {
    selector: ".dark #thread-detail-secondary-panel-handle",
    declarations: { width: "0", "background-color": "transparent" },
  },
  {
    selector: ".dark #split-workspace-empty-secondary-panel-handle",
    declarations: { width: "0", "background-color": "transparent" },
  },
  {
    selector: '.dark [data-testid="split-workspace-empty-panel-state"]',
    declarations: { "background-color": "var(--sidebar)" },
  },
  {
    selector: ".dark #thread-detail-secondary-panel-handle > span + span",
    declarations: { display: "none" },
  },
  {
    selector: ".dark .rounded-xl.border.border-border-seam.bg-surface-recessed",
    declarations: {
      "background-color": "var(--agent-surface-background)",
      "border-color": "transparent",
      "border-radius": "24px",
      padding: "10px 14px",
    },
  },
  {
    selector: ".dark input.border-input",
    declarations: { "background-color": "var(--control-background)" },
  },
  {
    selector: ".dark textarea.border-input",
    declarations: { "background-color": "var(--control-background)" },
  },
  {
    selector: ".dark select.border-input",
    declarations: { "background-color": "var(--control-background)" },
  },
  {
    selector: '.dark [role="combobox"].border-input',
    declarations: { "background-color": "var(--control-background)" },
  },
  {
    selector: ".dark [data-promptbox]",
    declarations: {
      "background-color": "var(--agent-surface-background)",
      "background-clip": "padding-box",
    },
  },
  {
    selector: ".dark [data-promptbox] [data-promptbox-editor-scroll]",
    declarations: {
      "background-color": "transparent",
      "border-radius": "11px 11px 0 0",
    },
  },
  {
    selector: ".dark [data-follow-up-composer]",
    declarations: { "background-color": "var(--background)" },
  },
  {
    selector: ".dark .thread-scrollbar > .flex.min-h-full.min-w-0.flex-col",
    declarations: { "background-color": "var(--bb-monokai-shell-panel)" },
  },
  {
    selector: ".dark [data-monokai-diff-shell]",
    declarations: { "background-color": "var(--agent-surface-background)" },
  },
  {
    selector: ".dark [data-monokai-diff-shell].sticky",
    declarations: { "background-color": "var(--surface-raised-solid)" },
  },
  {
    selector: ".dark [data-message-column] [data-markdown-preview] a.underline",
    declarations: {
      color: "var(--primary)",
      "text-decoration-line": "none",
    },
  },
  {
    selector: ".dark code.bg-muted\\/70",
    declarations: { "background-color": "var(--accent)" },
  },
  {
    selector: ".dark button.bg-primary",
    declarations: { "background-color": "var(--control-primary)", color: "var(--foreground)" },
  },
  {
    selector: ".dark button.bg-foreground",
    declarations: { "background-color": "var(--control-primary)", color: "var(--foreground)" },
  },
  {
    selector: ".dark button.bg-primary:hover",
    declarations: { "background-color": "var(--control-primary-hover)" },
  },
  {
    selector: ".dark button.bg-foreground:hover",
    declarations: { "background-color": "var(--control-primary-hover)" },
  },
  {
    selector: ".dark button.bg-secondary",
    declarations: {
      "background-color": "var(--secondary)",
      "border-width": "0",
    },
  },
  {
    selector: ".dark button.bg-secondary:hover",
    declarations: { "background-color": "var(--state-hover)" },
  },
  {
    selector: '.dark [data-promptbox-submit-action][aria-label="Stop run"]',
    declarations: {
      "background-color": "var(--destructive)",
      "border-color": "transparent",
      color: "var(--foreground)",
    },
  },
  {
    // Doubled class: bb re-declares six of these on the single-class selector
    // from a chunk that loads after this sheet, so a tie loses.
    selector: ".dark .bb-code-highlight.bb-code-highlight",
    declarations: {
      "background-color": "var(--bb-monokai-ground-content)",
      "--sh-identifier": "var(--bb-monokai-code-ink)",
      "--sh-property": "var(--bb-monokai-code-ink)",
      "--sh-sign": "var(--bb-monokai-code-ink)",
      "--sh-comment": "var(--bb-monokai-code-comment)",
      "--sh-keyword": "var(--bb-monokai-code-keyword)",
      "--sh-string": "var(--bb-monokai-code-string)",
      "--sh-class": "var(--bb-monokai-code-constant)",
      "--sh-entity": "var(--bb-monokai-code-entity)",
      "--sh-jsxliterals": "var(--bb-monokai-code-keyword)",
    },
  },
  {
    selector: "diffs-container",
    declarations: {
      "--diffs-dark-bg": "var(--bb-monokai-ground-content)",
      "--diffs-dark": "var(--bb-monokai-code-ink)",
    },
  },
  {
    selector: ".dark .canvas-prose",
    declarations: {
      "--canvas-prose-rule": "var(--border-hairline)",
      "--canvas-prose-code-well": "var(--bb-monokai-ground-content)",
    },
  },
];

function assertExpected(
  label: string,
  actual: Map<string, string>,
  expected: Map<string, string>,
  violations: string[],
): void {
  for (const [name, value] of expected) {
    const got = actual.get(name);
    if (got === undefined) {
      violations.push(`${label} ${name}: MISSING (bb default leaks in)`);
    } else if (got !== value) {
      violations.push(`${label} ${name}: expected ${value}, got ${got}`);
    }
  }
}

function channels(hex: string): [number, number, number] {
  const core = hex.replace("#", "");
  return [
    parseInt(core.slice(0, 2), 16),
    parseInt(core.slice(2, 4), 16),
    parseInt(core.slice(4, 6), 16),
  ];
}

function flatten(foreground: string, background: string): string {
  const core = foreground.replace("#", "");
  const alpha = core.length === 8 ? parseInt(core.slice(6, 8), 16) / 255 : 1;
  const [frontRed, frontGreen, frontBlue] = channels(foreground);
  const [backRed, backGreen, backBlue] = channels(background);
  return `#${[
    Math.round(alpha * frontRed + (1 - alpha) * backRed),
    Math.round(alpha * frontGreen + (1 - alpha) * backGreen),
    Math.round(alpha * frontBlue + (1 - alpha) * backBlue),
  ]
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("")}`;
}

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [red, green, blue] = channels(hex);
  return (
    0.2126 * srgbToLinear(red / 255) +
    0.7152 * srgbToLinear(green / 255) +
    0.0722 * srgbToLinear(blue / 255)
  );
}

function contrast(a: string, b: string): number {
  const left = luminance(a);
  const right = luminance(b);
  const high = Math.max(left, right);
  const low = Math.min(left, right);
  return (high + 0.05) / (low + 0.05);
}

function requireContrast(
  label: string,
  foreground: string,
  background: string,
  minimum: number,
  violations: string[],
): void {
  const ratio = contrast(flatten(foreground, background), background);
  if (ratio < minimum) {
    violations.push(`${label}: ${ratio.toFixed(2)}:1 (needs ${minimum.toFixed(1)}:1)`);
  }
}

/** Every hex literal must be a six-digit palette colour, with optional alpha. */
function auditHexColors(clean: string, violations: string[]): void {
  for (const match of clean.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    const color = match[0].toLowerCase();
    const base = colorBase(color);
    const line = clean.slice(0, match.index).split("\n").length;
    if (base === null) {
      violations.push(`line ${line}: ${color} must use six RGB digits plus optional alpha`);
    } else if (!allowedBases.has(base)) {
      violations.push(`line ${line}: ${color} is off-contract`);
    }
  }
}

export function auditTheme(source: string): void {
  const clean = stripComments(source);
  const violations: string[] = [];
  const rules = parseRules(clean, violations);
  auditHexColors(clean, violations);

  const darkRules = rules.filter((rule) => rule.selectors.includes(".dark"));
  if (darkRules.length !== 1) {
    violations.push(`.dark root: expected one rule, found ${darkRules.length}`);
  }
  const dark = darkRules[0]?.declarations ?? new Map<string, string>();
  assertExpected(".dark", dark, darkExpected, violations);
  for (const name of dark.keys()) {
    if (name.startsWith("--") && !darkExpected.has(name)) {
      violations.push(`.dark ${name}: UNREGISTERED (add its role to the audit)`);
    }
  }

  for (const required of requiredRules) {
    const selector = collapse(required.selector);
    const matches = rules.filter((rule) => rule.selectors.includes(selector));
    if (matches.length !== 1) {
      violations.push(`${selector}: expected one rule, found ${matches.length}`);
      continue;
    }
    assertExpected(
      selector,
      requiredAt(matches, 0, selector).declarations,
      declarationMap(required.declarations),
      violations,
    );
  }

  const token = (name: string): string => dark.get(name) ?? "#000000";
  for (const [foreground, background, floor] of [
    ["--foreground", "--background", 4.5],
    ["--muted-foreground", "--background", 4.5],
    ["--readback-foreground", "--background", 4.5],
    ["--tertiary-foreground", "--background", 4.5],
    // The faint text tier carries labels, hints, and placeholders, so it is text.
    ["--subtle-foreground", "--background", 4.5],
    ["--subtle-foreground", "--sidebar", 4.5],
    ["--subtle-foreground", "--popover", 4.5],
    // Focus is a non-text indicator: 3:1 against each ground it draws on.
    ["--ring", "--background", 3],
    ["--ring", "--sidebar", 3],
    ["--ring", "--popover", 3],
    ["--sidebar-foreground", "--sidebar", 4.5],
    ["--primary-foreground", "--primary", 4.5],
    ["--destructive-foreground", "--destructive", 4.5],
    // A machine globe is a glyph, not text, so it answers to the 3:1 non-text floor.
    ["--machine-1", "--sidebar", 3],
    ["--machine-2", "--sidebar", 3],
    ["--machine-3", "--sidebar", 3],
    ["--machine-4", "--sidebar", 3],
    ["--machine-5", "--sidebar", 3],
    ["--machine-6", "--sidebar", 3],
  ] as const) {
    requireContrast(
      `${foreground} on ${background}`,
      token(foreground),
      token(background),
      floor,
      violations,
    );
  }
  for (const [label, tint] of [
    ["destructive surface", roleValues["feedback.error08"]],
    ["destructive hover", withAlpha(palette.feedback.error, 0x33)],
  ] as const) {
    requireContrast(
      `--destructive-text on ${label}`,
      roleValues["feedback.errorText"],
      flatten(tint, palette.shell.panel),
      4.5,
      violations,
    );
  }
  requireContrast(
    "primary button text",
    palette.text.ink,
    flatten(layers.selected, flatten(layers.control, roleValues["solid.raised"])),
    4.5,
    violations,
  );
  requireContrast(
    "secondary button text",
    palette.text.ink,
    roleValues["solid.recessed"],
    4.5,
    violations,
  );
  for (const [index, background] of ansi.entries()) {
    requireContrast(
      `--ansi-bg-fg-${index} on --ansi-${index}`,
      requiredAt(ansiForegrounds, index, "ANSI foreground"),
      background,
      index === 8 ? 4 : 4.5,
      violations,
    );
  }
  requireContrast(
    "code comment on content ground",
    roleValues["text.comment60"],
    palette.ground.content,
    3.95,
    violations,
  );

  if (violations.length > 0) {
    throw new Error(
      `bb Monokai contract audit failed — ${violations.length} violation(s):\n  ${violations.join("\n  ")}`,
    );
  }
}

async function emit(path: string, output: string, check: boolean): Promise<void> {
  const current = await readFile(path, "utf8").catch(() => null);
  if (check) {
    if (current !== output) {
      throw new Error(`${path} is stale. Run bun run generate:theme.`);
    }
  } else if (current !== output) {
    await writeFile(path, output);
  }
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const css = renderTheme(await readFile(themePath, "utf8"));
  auditTheme(css);
  await emit(themePath, css, check);
  await emit(palettePreviewPath, renderPalettePreview(), check);

  const codeTheme = renderCodeTheme(readCodeThemeRules().rules);
  await emit(codeThemePath, `${JSON.stringify(codeTheme, null, 2)}\n`, check);

  console.log("bb Monokai generated and contract audit passed.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
