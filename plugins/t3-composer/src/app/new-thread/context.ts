import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { createContext, type RefObject } from "react";
import type { HandPicks } from "./pick-by-hand";

/** Hears each selection of a composer with presets, before it paints. */
export type TrackSelection = (composer: PluginComposerApi, selection: ComposerSelection) => void;

// The composer renders through bb, so what surrounds it reaches it by context.

export const PopupSelection = createContext<TrackSelection | null>(null);
/** Where the composer inside puts its handle. Null where nothing outside it needs one. */
export const PopupComposer = createContext<RefObject<PluginComposerApi | null> | null>(null);
/** Where the popup's editor goes, or `passive` where the popup keeps the caret out of it. */
export const PopupEditor = createContext<RefObject<HTMLElement | null> | "passive" | null>(null);
/** The hand picks of the draft on screen; null in a composer that starts no thread of its own. */
export const HandPicksContext = createContext<HandPicks | null>(null);
