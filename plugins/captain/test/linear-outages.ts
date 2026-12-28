const SET_UP =
  "connect Linear with bb linear install (bb linear status shows what is missing), then run bb plugin enable scott-tasks and bb plugin config scott-tasks set backend linear";

/**
 * Each reason Captain cannot get to its tasks, as the command line and Captain
 * settings must both say it. Only a missing setup may name setup steps.
 */
export const LINEAR_OUTAGES = {
  "Tasks not installed": {
    reason: "Captain keeps tasks in Linear, and the Tasks plugin (scott-tasks) is not installed",
    fix: `install scott-tasks from the marketplace Captain came from, ${SET_UP}`,
  },
  "Tasks stopped": {
    reason: "Captain keeps tasks in Linear, and the Tasks plugin (scott-tasks) is not running",
    fix: "run bb plugin enable scott-tasks, or bb plugin reload scott-tasks if bb plugin list shows it enabled, then retry",
  },
  "Tasks not set to Linear": {
    reason:
      "Captain keeps tasks in Linear, and the Tasks plugin (scott-tasks) is not set to Linear",
    fix: SET_UP,
  },
  "not signed in": {
    reason:
      "Captain keeps tasks in Linear, and Linear refuses bb access (Linear Tasks: unauthorized)",
    fix: "run bb linear install and allow the repo's team; if that changes nothing, rebind the repo with bb captain repo bind",
  },
  "another version of Tasks": {
    reason:
      "Captain keeps tasks in Linear, and the Tasks plugin (scott-tasks) does not match this Captain: Linear Tasks: incompatible",
    fix: "run bb plugin reload scott-tasks and bb plugin reload captain",
  },
  "Tasks reloaded": {
    reason:
      "Captain cannot reach Linear right now: the Tasks plugin just restarted (Tasks generation changed; renegotiate)",
    fix: "retry shortly",
  },
  "warming up": {
    reason:
      "Captain cannot reach Linear right now: bb is still loading its tasks (Linear Tasks: warming)",
    fix: "retry shortly",
  },
  "rate limited": {
    reason:
      "Captain cannot reach Linear right now: Linear is limiting how often bb may ask (Linear Tasks: rate_limited)",
    fix: "retry after 90000 ms",
  },
  offline: {
    reason:
      "Captain cannot reach Linear right now: bb cannot connect to it (Linear Tasks: offline)",
    fix: "retry shortly",
  },
  "timed out": {
    reason:
      "Captain cannot reach Linear right now: it did not answer in time (Linear Tasks: timeout)",
    fix: "retry shortly",
  },
  unavailable: {
    reason:
      "Captain cannot reach Linear right now: the Tasks plugin did not answer (Linear Tasks: unavailable)",
    fix: "retry shortly; if it goes on, check with bb plugin list that scott-tasks and linear-agent run, and that scott-tasks has backend linear",
  },
} as const;
