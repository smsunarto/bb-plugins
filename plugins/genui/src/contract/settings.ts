// The plugin's settings. The server declares them; the page reads them with useSettings.

export const MOTION_SETTINGS = {
  animations: {
    type: "boolean",
    label: "Animations",
    description:
      "Lets inline UI move: text fades in, rows and cards rise into place, charts draw, sections glide open, and maps and carousels scroll smoothly. Off, nothing moves: everything appears at once and transitions are instant. The system's reduced-motion setting is honoured either way. Sandboxed apps keep their own motion.",
    default: true,
  },
} as const;

/** Lets agents read what interactive blocks show (the ui_state tool). */
export const SELECTION_SETTINGS = {
  shareSelections: {
    type: "boolean",
    label: "Share selections",
    description:
      "Let the agent read filters shared by interactive blocks in this thread for up to 24 hours. Turning this off clears recent selections.",
    default: true,
  },
} as const;

/**
 * Local (bb-plugins): after a person's thread goes idle on a reply whose
 * ```ui blocks fail, genui asks the agent once, agent-only, to resend them
 * fixed. Claude Code defers check_ui, so agents there seldom ran it first.
 */
export const UI_REPAIR_SETTINGS = {
  uiRepair: {
    type: "boolean",
    label: "Repair broken UI",
    description:
      "When a reply's UI block can't render, asks the agent once, in the background, to send it again fixed. Each repair is one more agent turn.",
    default: true,
  },
} as const;

export const WEB_SETTINGS = {
  webLookups: {
    type: "boolean",
    label: "Web lookups",
    description:
      "Lets inline UI fetch from the web, through this BB server. ImageSearch and Gallery searches send their search words to Wikimedia Commons (commons.wikimedia.org) and load the photo from upload.wikimedia.org. Map sends the names of places given without coordinates to Photon (photon.komoot.io), loads map tiles from OpenStreetMap (tile.openstreetmap.org), and asks Wikipedia (en.wikipedia.org) and Commons for the lead photo of places that name a Wikipedia article. Images given as https links are fetched from the site in the link. Each request names this plugin in its User-Agent; the service sees this machine's IP address and that request, and nothing else is sent: no cookies, thread text or account details. Answers are cached in this plugin's database. Off: nothing is fetched, and those components say so.",
    default: true,
  },
} as const;
