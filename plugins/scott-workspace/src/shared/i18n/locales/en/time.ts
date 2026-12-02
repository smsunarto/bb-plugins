// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/i18n/locales/en/time.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Words around dates and times. Day and month names come from Intl (src/shared/time.ts), not from here.
export default {
  "time.today": "Today",
  "time.tomorrow": "Tomorrow",
  "time.yesterday": "Yesterday",
  "time.at": "at {time}",
  "time.onAt": "on {date} at {time}",
  "time.dayTime": "{date} · {time}",
  "time.h": "{h}h",
  "time.m": "{m}m",
  "time.hm": "{h}h {m}m",
  "time.now": "now",
  "time.ageM": "{n}m",
  "time.ageH": "{n}h",
  "time.ageD": "{n}d",
  "time.justNow": "just now",
  "time.ago": "{age} ago",
  // Leftovers that fell between the area batches; a first pass like the rest (../../REVIEW.md).
  "time.am": "AM",
  "time.pm": "PM",
  "time.amShort": "am",
  "time.pmShort": "pm",
  "time.noon": "Noon",
  "time.withPeriod": "{time} {period}",
  "time.withPeriodShort": "{time}{period}",
  "time.hourWithPeriod": "{hour} {period}",
  "time.hourWithPeriodShort": "{hour}{period}",
} satisfies Record<string, import("../../types").Message>;
