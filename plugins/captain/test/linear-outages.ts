/**
 * Each reason Captain cannot get to its tasks, as the command line and Captain
 * settings must both say it. Only a missing setup may name setup steps.
 */
export const LINEAR_OUTAGES = {
  "Linear Agent not installed": {
    reason:
      "Captain keeps tasks in Linear, and the Linear Agent plugin (linear-agent) is not installed",
    fix: "install linear-agent from the repository Captain came from, then connect Linear with bb linear install (bb linear status shows what is missing)",
  },
  "Linear Agent stopped": {
    reason:
      "Captain keeps tasks in Linear, and the Linear Agent plugin (linear-agent) is not running",
    fix: "run bb plugin enable linear-agent, or bb plugin reload linear-agent if bb plugin list shows it enabled, then retry",
  },
  "not signed in": {
    reason: "Captain keeps tasks in Linear, and Linear refuses bb access (Linear: unauthorized)",
    fix: "run bb linear install and allow the repo's team; if that changes nothing, rebind the repo with bb captain repo bind",
  },
  "another version of Linear Agent": {
    reason:
      "Captain keeps tasks in Linear, and the Linear Agent plugin (linear-agent) does not match this Captain: Linear: incompatible",
    fix: "run bb plugin reload linear-agent and bb plugin reload captain",
  },
  "Linear Agent reloaded": {
    reason:
      "Captain cannot reach Linear right now: the Linear Agent plugin just restarted (task API generation changed; renegotiate)",
    fix: "retry shortly",
  },
  "warming up": {
    reason:
      "Captain cannot reach Linear right now: bb is still loading its tasks (Linear: warming)",
    fix: "retry shortly",
  },
  "rate limited": {
    reason:
      "Captain cannot reach Linear right now: Linear is limiting how often bb may ask (Linear: rate_limited)",
    fix: "retry after 90000 ms",
  },
  offline: {
    reason: "Captain cannot reach Linear right now: bb cannot connect to it (Linear: offline)",
    fix: "retry shortly",
  },
  "timed out": {
    reason: "Captain cannot reach Linear right now: it did not answer in time (Linear: timeout)",
    fix: "retry shortly",
  },
  unavailable: {
    reason:
      "Captain cannot reach Linear right now: the Linear Agent plugin did not answer (Linear: unavailable)",
    fix: "retry shortly; if it goes on, check with bb plugin list that linear-agent runs",
  },
} as const;
