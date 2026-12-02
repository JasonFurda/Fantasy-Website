// When Pick'ems are open.
//
// Picks for fantasy week N open Tuesday 5:00 AM and lock Thursday 5:00 PM, US
// Eastern, in the days before that week's Thursday kickoff. The times are
// Eastern wall-clock times, so they're converted to instants with the
// America/New_York offset in force on that date — DST is handled by the zone
// data, never by a hard-coded -4/-5.
//
// Week N's Thursday is the same calendar mapping the rest of the site uses
// (week 1 = the Thursday after Labor Day; see ranking-week.ts).
//
// Pure — no server-only imports — so the server action and the page agree on
// exactly the same window.

import { nextKickoffWeek, weekOneThursday } from "@/lib/ranking-week";

const ZONE = "America/New_York";
const DAY_MS = 24 * 60 * 60 * 1000;

const OPEN_HOUR = 5; // Tuesday 5:00 AM ET
const LOCK_HOUR = 17; // Thursday 5:00 PM ET

/** America/New_York's offset from UTC at instant `t`, in ms (e.g. -4h in EDT). */
function zoneOffsetMs(t: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(t));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The instant at which Eastern wall-clock time reads y-m-d h:00. Checks the
 *  offset twice so a date on the far side of a DST switch from the first guess
 *  still lands right (5 AM and 5 PM are never inside the 2 AM switch gap). */
function easternTime(y: number, m: number, d: number, hour: number): Date {
  const guess = Date.UTC(y, m - 1, d, hour);
  const first = guess - zoneOffsetMs(guess);
  const second = guess - zoneOffsetMs(first);
  return new Date(second);
}

/** Week `week`'s kickoff Thursday as an Eastern calendar date. */
function kickoffDate(year: number, week: number): Date {
  return new Date(weekOneThursday(year).getTime() + (week - 1) * 7 * DAY_MS);
}

/** When picks for a week open: the Tuesday before its kickoff, 5:00 AM ET. */
export function pickemOpensAt(year: number, week: number): Date {
  const tue = new Date(kickoffDate(year, week).getTime() - 2 * DAY_MS);
  return easternTime(
    tue.getUTCFullYear(),
    tue.getUTCMonth() + 1,
    tue.getUTCDate(),
    OPEN_HOUR,
  );
}

/** When picks for a week lock: its kickoff Thursday, 5:00 PM ET. */
export function pickemLocksAt(year: number, week: number): Date {
  const thu = kickoffDate(year, week);
  return easternTime(
    thu.getUTCFullYear(),
    thu.getUTCMonth() + 1,
    thu.getUTCDate(),
    LOCK_HOUR,
  );
}

export type PickemWindow = {
  year: number;
  /** The week this window is about: the one open for picks, or — between a
   *  lock and the next opening — the most recently locked one. */
  week: number;
  /** open: picks for `week` can be made/changed now.
   *  locked: `week` is past its lock (being played, or just finished).
   *  upcoming: no week of this season has opened yet (preseason). */
  status: "open" | "locked" | "upcoming";
  opensAt: Date;
  locksAt: Date;
  /** The next window to open (equals `week` while upcoming). */
  nextWeek: number;
  nextOpensAt: Date;
};

/** The Pick'ems window for a season at `now`. */
export function pickemWindow(year: number, now: Date = new Date()): PickemWindow {
  // The first week whose games haven't kicked off by today (Eastern): through
  // Thursday that's this week's, from Friday on it's next week's.
  const w = nextKickoffWeek(now, year);
  const opensAt = pickemOpensAt(year, w);

  if (now >= opensAt) {
    const locksAt = pickemLocksAt(year, w);
    return {
      year,
      week: w,
      status: now < locksAt ? "open" : "locked",
      opensAt,
      locksAt,
      nextWeek: w + 1,
      nextOpensAt: pickemOpensAt(year, w + 1),
    };
  }

  // Before this week's Tuesday opening: last week is the one on display
  // (being played Fri–Mon, or just finished early Tuesday).
  if (w <= 1) {
    return {
      year,
      week: 1,
      status: "upcoming",
      opensAt,
      locksAt: pickemLocksAt(year, 1),
      nextWeek: 1,
      nextOpensAt: opensAt,
    };
  }
  return {
    year,
    week: w - 1,
    status: "locked",
    opensAt: pickemOpensAt(year, w - 1),
    locksAt: pickemLocksAt(year, w - 1),
    nextWeek: w,
    nextOpensAt: opensAt,
  };
}

/** "Tue, Dec 8, 5:00 AM ET" */
export function formatEastern(d: Date): string {
  const s = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
  return `${s} ET`;
}
