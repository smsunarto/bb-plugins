// Whether the plugin's UI may move: the system's reduced motion and the
// Animations setting. Apart from motion.ts, since the placeholder of a block
// whose code still loads needs only this.
import { useSettings } from "@get-bb/plugin-sdk/app";
import type { MOTION_SETTINGS } from "../../../contract/settings";

/** Live: follows the OS setting without a reload. */
const SYSTEM_REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)");

const ANIMATIONS: keyof typeof MOTION_SETTINGS = "animations";
/**
 * The Animations setting turned off, as a block last read it. Kept in
 * localStorage too: BB answers useSettings after the first blocks of a fresh
 * page have mounted, and they would play the entrances the user turned off.
 */
const ANIMATIONS_OFF_STORAGE = "bb.genui.animationsOff";
let animationsOff = readAnimationsOff();

function readAnimationsOff(): boolean {
  try {
    return localStorage.getItem(ANIMATIONS_OFF_STORAGE) !== null;
  } catch {
    return false;
  }
}

function rememberAnimationsOff(off: boolean): void {
  if (off === animationsOff) return;
  animationsOff = off;
  try {
    if (off) localStorage.setItem(ANIMATIONS_OFF_STORAGE, "1");
    else localStorage.removeItem(ANIMATIONS_OFF_STORAGE);
  } catch {
    // Storage unavailable: a fresh page moves until BB answers.
  }
}

/**
 * Whether to hold still: the system asks for reduced motion, or the plugin's
 * Animations setting is off. Read at the moment of moving, so both apply
 * without a reload.
 */
export function reducedMotion(): boolean {
  return animationsOff || SYSTEM_REDUCED_MOTION.matches;
}

/**
 * The Animations setting turned off; the caller re-renders when it changes,
 * for motion that is already running (a 3D frame loop).
 */
export function useAnimationsOff(): boolean {
  const { values } = useSettings();
  // During render, before what mounts with the caller runs its entrances.
  if (values !== undefined) rememberAnimationsOff(values[ANIMATIONS] === false);
  return animationsOff;
}

const STILL = { "data-genui-motion": "off" } as const;
const MOVING = {} as const;

/**
 * The attributes for the outer element of what the plugin mounts (a block's
 * frame, a placeholder, a portal). With the Animations setting off that is
 * `data-genui-motion="off"`, under which app.css stops every CSS transition
 * and animation; the Web Animations here and the smooth scrolls elsewhere
 * check reducedMotion().
 */
export function useMotionScope(): { readonly "data-genui-motion"?: "off" } {
  return useAnimationsOff() ? STILL : MOVING;
}
