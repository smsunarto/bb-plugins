import type { Machine, Overview } from "../../src/shared/contract.ts";
import { HISTORY_STEPS } from "../../src/shared/limits.ts";

const GB = 1024 ** 3;
const MINUTE = 60_000;
/** Made-up numbers for tests and pictures. */
export const NOW = Date.UTC(2026, 11, 29, 18, 0, 0);

/** An hour that wanders around `base` the same way every time. */
export function hour(base: number, swing: number, seed: number, from = 0): (number | null)[] {
  return Array.from({ length: HISTORY_STEPS }, (_, step) => {
    if (step < from) return null;
    const wave =
      Math.sin(step / 7 + seed) * 0.6 +
      Math.sin(step / 2.3 + seed * 3) * 0.3 +
      Math.sin(step * 1.7 + seed) * 0.1;
    return Math.min(1, Math.max(0.01, base + wave * swing));
  });
}

const thread = (id: string, title: string) => ({ id, title });

export const devPc: Machine = {
  id: "host_pc",
  name: "Dev PC",
  icon: { kind: "desktop", os: { family: "linux", id: "omarchy", idLike: ["arch"] } },
  system: "Omarchy 4.6.1",
  online: true,
  seenAt: NOW,
  reading: {
    at: NOW - 3_000,
    cores: 16,
    cpu: 0.46,
    memory: { used: 47.1 * GB, total: 62.3 * GB },
    disk: { used: 2450 * GB, total: 2960 * GB },
    gpu: 0.03,
    gpuNote: "your programs",
  },
  problem: null,
  topProblem: null,
  pressure: null,
  history: {
    cpu: hour(0.42, 0.3, 1),
    memory: hour(0.74, 0.05, 2),
    gpu: hour(0.05, 0.05, 4),
  },
  top: {
    at: NOW - 9_000,
    threads: [
      {
        threads: [thread("thr_1", "[Source Control] Fix stale review count")],
        folder: null,
        cpu: 0.21,
        memory: 6.2 * GB,
        processes: 41,
      },
      {
        threads: [thread("thr_2", "[GTD Sidebar] Snooze keeps its place after a reload")],
        folder: null,
        cpu: 0.09,
        memory: 3.4 * GB,
        processes: 18,
      },
      {
        threads: [thread("thr_3", "[Captain] Dismiss button")],
        folder: null,
        cpu: 0.04,
        memory: 2.9 * GB,
        processes: 22,
      },
      {
        threads: [thread("thr_5", "[World Engine] Terrain streaming on the build server")],
        folder: null,
        cpu: 0.02,
        memory: 1.8 * GB,
        processes: 9,
      },
      {
        threads: [thread("thr_6", "[Recipe] Import from a photo")],
        folder: null,
        cpu: 0.004,
        memory: 0.7 * GB,
        processes: 4,
      },
      {
        threads: [thread("thr_7", "[Fabula] Map tiles")],
        folder: null,
        cpu: 0,
        memory: 0.6 * GB,
        processes: 4,
      },
      {
        threads: [thread("thr_8", "[Repo] Bun 1.5")],
        folder: null,
        cpu: 0,
        memory: 0.5 * GB,
        processes: 4,
      },
    ],
    others: [
      { name: "bb", cpu: 0.03, memory: 3.1 * GB, processes: 19 },
      { name: "chrome", cpu: 0.02, memory: 4.6 * GB, processes: 37 },
      { name: "Hyprland", cpu: 0.01, memory: 0.3 * GB, processes: 1 },
      { name: "dockerd", cpu: 0.002, memory: 0.2 * GB, processes: 1 },
    ],
  },
};

export const personalMac: Machine = {
  id: "host_mac",
  name: "Personal Mac",
  icon: { kind: "laptop", os: { family: "macos", id: null, idLike: [] } },
  system: "macOS 26.7.3",
  online: true,
  seenAt: NOW,
  reading: {
    at: NOW - 4_000,
    cores: 12,
    cpu: 0.14,
    memory: { used: 33.8 * GB, total: 36 * GB },
    disk: { used: 610 * GB, total: 926 * GB },
    gpu: 0.18,
    gpuNote: null,
  },
  problem: null,
  topProblem: null,
  pressure: "memory",
  history: {
    cpu: hour(0.18, 0.12, 5),
    memory: hour(0.88, 0.07, 6).map((value, step) => (step > 90 ? 0.94 : value)),
    gpu: hour(0.2, 0.15, 8),
  },
  top: {
    at: NOW - 12_000,
    threads: [
      {
        threads: [
          thread("thr_9", "[Recorder] Review window"),
          thread("thr_4", "Record the screen in 60 fps"),
        ],
        folder: null,
        cpu: 0.05,
        memory: 1.9 * GB,
        processes: 12,
      },
    ],
    others: [
      { name: "Aside", cpu: 0.04, memory: 7.4 * GB, processes: 31 },
      { name: "WindowServer", cpu: 0.02, memory: 0.9 * GB, processes: 1 },
      { name: "bb", cpu: 0.01, memory: 0.8 * GB, processes: 6 },
    ],
  },
};

export const devMac: Machine = {
  id: "host_devmac",
  name: "Dev Mac",
  icon: { kind: "laptop", os: { family: "macos", id: null, idLike: [] } },
  system: "macOS 27.3.1",
  online: false,
  seenAt: NOW - 38 * MINUTE,
  reading: {
    at: NOW - 38 * MINUTE,
    cores: 10,
    cpu: 0.08,
    memory: { used: 14 * GB, total: 32 * GB },
    disk: { used: 400 * GB, total: 926 * GB },
    gpu: null,
    gpuNote: "Not readable",
  },
  problem: null,
  topProblem: null,
  pressure: null,
  history: {
    cpu: hour(0.1, 0.08, 9).map((value, step) => (step > 43 ? null : value)),
    memory: hour(0.44, 0.03, 10).map((value, step) => (step > 43 ? null : value)),
    gpu: hour(0, 0, 1).map(() => null),
  },
  top: { at: NOW - 38 * MINUTE, threads: [], others: [] },
};

export const overview = (machines: Machine[] = [devPc, personalMac, devMac]): Overview => ({
  now: NOW,
  machines,
});
