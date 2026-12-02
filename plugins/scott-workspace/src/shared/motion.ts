// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/motion.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// The one motion scale both apps share. Every transition and animation takes its length from DUR and its curve
// from EASE: the Mac through the --dur-* and --ease-* custom properties in styles.css (motionTokens.test.ts keeps them
// equal to these), the phone through Reanimated. Loops (the working matrix, shimmers, spinners, pulses) keep their own
// periods, and springs (the card morph below) their own physics.
// instant: hover and press feedback. fast: small things appearing (menus, popovers, chevrons, colour changes).
// base: panels, sheets and toasts. slow: anything that slides or resizes. long: a fade you should notice (a new-message
// dot). highlight: a flash that marks what just changed.
export const DUR = {
  instant: 100,
  fast: 150,
  base: 200,
  slow: 250,
  long: 600,
  highlight: 1200,
} as const;
// standard moves and resizes things: a soft start and a long settle, fitted to Pontus Abrahamsson's clip in #271 (the
// sidebar). enter brings things in: fast out of the gate, then easing to rest. exit takes things out, speeding up as they go.
export const EASE = {
  standard: [0.35, 0.67, 0.04, 0.98],
  enter: [0.23, 1, 0.32, 1],
  exit: [0.4, 0, 1, 1],
} as const;
export const easeCss = (e: readonly number[]): string => `cubic-bezier(${e.join(",")})`;

// The one slide both apps move list rows with: the standard curve at the slow length. The Mac's FLIP glide and the
// phone app's Reanimated layout transitions read it here.
export const SLIDE_MS = DUR.slow;
export const SLIDE_EASE = EASE.standard;
export const SLIDE_CSS = easeCss(SLIDE_EASE);

/** The slide's progress at time fraction t (0–1), for motion CSS can't run, like a scroll that follows a growing chat. */
export function slideAt(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const [x1, y1, x2, y2] = SLIDE_EASE;
  const at = (a: number, b: number, s: number) =>
    3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  let lo = 0,
    hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (at(x1, x2, mid) < t) lo = mid;
    else hi = mid;
  }
  return at(y1, y2, (lo + hi) / 2);
}

// The card → decided-line morph: a spring, as in Sileo, where the slide is a bezier. The bezier puts half its
// travel in the first 50 ms, which reads as a jump on a shape this big; a spring leaves from rest and slows all the way in,
// so the card, the pill and the chat below move as one body. Mass 1, stiffness 500, damping 38 (damping ratio 0.85):
// 0.6% overshoot, within 1% by 200 ms and 0.5% by 300 ms. The phone runs it as a Reanimated spring; the Mac runs the
// same curve as CSS linear(), sampled every 10 ms over MORPH_MS, when it is within 0.1%.
export const MORPH_SPRING = { mass: 1, stiffness: 500, damping: 38 } as const;
export const MORPH_MS = 400;
const morphAt = (t: number): number => {
  const { mass, stiffness, damping } = MORPH_SPRING;
  const w = Math.sqrt(stiffness / mass),
    z = damping / (2 * Math.sqrt(stiffness * mass)),
    wd = w * Math.sqrt(1 - z * z);
  return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t));
};
export const MORPH_CSS = `linear(${Array.from({ length: MORPH_MS / 10 + 1 }, (_, i) => (i === MORPH_MS / 10 ? 1 : +morphAt(i / 100).toFixed(4))).join(", ")})`;
