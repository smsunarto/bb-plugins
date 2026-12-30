/**
 * Antigravity can finish an otherwise successful turn with this notice on its
 * own last line, even after streaming part of an answer. Match the notice,
 * not ordinary advice about quotas or a quoted example in a review.
 */
const NOTICE =
  /(?:^|\n)⚠\uFE0F? Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in ([^.\r\n]+)\.)?$/u;
const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/u;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

/** The countdown started when the turn ended, even if we first read it after a reload. */
export function quotaFailure(text: string, endedAt: number) {
  const notice = NOTICE.exec(text.trimEnd());
  if (!notice) return null;
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] = DURATION.exec(notice[1] ?? "") ?? [];
  const delaySeconds =
    ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  // Without a reliable deadline, report the outage but don't block a later attempt.
  if (delaySeconds <= 0 || delaySeconds > WEEK_SECONDS) return { reason: "provider quota reached" };
  const retryAt = endedAt + delaySeconds * 1000;
  const reset = new Date(retryAt).toISOString().slice(0, 19).replace("T", " ");
  return { reason: `provider quota reached until ${reset} UTC`, retryAt };
}
