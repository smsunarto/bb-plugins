/**
 * What macOS's own tools print. No Mac was at hand to capture these on, so they
 * are quoted from people who published theirs:
 *
 * - `SYSCTL_CALM`, `IOREG`: an M2 Pro with 32 GB, in koding88/MacBook-Optimization-Script,
 *   docs/research/chip-review/monitoring.md. `memory_pressure` said 48% free beside it.
 * - `SYSCTL_SHORT`: a Mac with 16 GB, in jonbaldie/type-db, preflight.log, beside
 *   "System-wide memory free percentage: 24%". Only the level is filled in from that line.
 * - The start times, groups and parents in `PS`: macOS 27, in HSpector1/The-Movies, PS.txt.
 *   Users, memory, CPU time and the bare names are filled in the way `ps(1)` describes them.
 * - `LSOF`: written by hand, in the shape bb's own reader of `lsof -F pn` expects.
 */
export const SYSCTL_CALM = `hw.memsize: 34359738368
kern.memorystatus_level: 48
kern.memorystatus_vm_pressure_level: 2
`;
export const SYSCTL_SHORT = `hw.memsize: 17179869184
kern.memorystatus_level: 24
kern.memorystatus_vm_pressure_level: 2
`;

export const IOREG = `+-o AGXAcceleratorG14X  <class AGXAcceleratorG14X, id 0x100000abc, registered, matched, active, busy 0 (0 ms), retain 80>
    {
      "IOClass" = "AGXAcceleratorG14X"
      "model" = "Apple M2 Pro"
      "gpu-core-count" = 19
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=5170593792,"Tiler Utilization %"=18,"recoveryCount"=0,"lastRecoveryTime"=0,"Renderer Utilization %"=17,"TiledSceneBytes"=1179648,"Device Utilization %"=18,"SplitSceneCount"=0,"Allocated PB Size"=101449728,"In use system memory"=675037184}
    }

`;
/** The other name, of an AMD card, in autonomous-ai/openharness. */
export const IOREG_AMD = `      "PerformanceStatistics" = {"GPU Activity(%)"=7,"Fan Speed(%)"=20}\n`;

/** The person bb runs as. */
export const UID = 501;
/**
 * 9500 is bb's daemon and 9501 this plugin's worker. The bridges 9510 and 9520 each
 * run an agent, as bb's processes stand on Dev PC.
 */
export const PS = `    0     1     0     1  21504   3:41.08 Thu Oct  8 16:10:56 2026     launchd
    0    87     1    87  48896 1-02:11:09.50 Thu Oct  8 16:11:05 2026     logd
   88   391     1   391 900000 9-00:00:00.00 Thu Oct  8 16:11:09 2026     WindowServer
  501  9500     1  9500 210944  12:00.00 Thu Oct  8 16:20:00 2026     node
  501  9501  9500  9500  90112   0:03.20 Thu Oct  8 16:20:05 2026     node
  501  9510  9500  9510 120000   0:10.00 Fri Oct  9 09:00:00 2026     node
  501  9511  9510  9510 400000   1:00.00 Fri Oct  9 09:00:01 2026     claude
  501  9512  9511  9512  50000   0:00.50 Fri Oct  9 09:30:00 2026     swift-frontend
  501  9520  9500  9520 110000   0:11.00 Fri Oct  9 09:10:00 2026     node
  501  9521  9520  9520 300000   0:20.00 Fri Oct  9 09:10:01 2026     codex
  501   700     1   700 800000 1-02:44:01.75 Thu Oct  8 17:00:00 2026     Google Chrome Helper (Renderer)
`;

export const LSOF = `p9511
fcwd
n/Users/me/git/shop
p9521
fcwd
n/Users/me/git/shop
p700
fcwd
n/
`;
