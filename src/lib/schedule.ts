// When each mission is open: from midnight to midnight Eastern Time on
// the mission's date, the same instant for everyone.

/** Program dates and length. Missions are seeded with these dates; admins
 *  can change each one at /admin/missions. */
export const TOTAL_DAYS = 10;
export const FIRST_DATE = '2026-12-15';

/** Hackatime time counts from midnight ET on this date: projects with no
 *  time since then aren't offered on the submit page. */
export const TRACKING_START_DATE = '2026-12-13';

/** Every mission opens and closes at midnight here. */
export const MISSION_TIME_ZONE = 'America/New_York';

/** "2026-12-15" + 2 days = "2026-12-17" */
export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** How far ahead of UTC the zone's clocks are at that instant, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant the clocks in `timeZone` read 00:00 on `isoDate`. */
export function localMidnight(isoDate: string, timeZone: string): Date {
  return localClock(isoDate, 0, timeZone);
}

/** The instant the clocks in `timeZone` read `hour`:00 on `isoDate`. */
export function localClock(isoDate: string, hour: number, timeZone: string): Date {
  const naive = Date.parse(`${isoDate}T${String(hour).padStart(2, '0')}:00:00Z`);
  let guess = naive - offsetAt(naive, timeZone);
  // once more, in case a clock change sits between the two
  guess = naive - offsetAt(guess, timeZone);
  return new Date(guess);
}

export interface MissionWindow {
  start: Date;
  end: Date;
}

/** Missions that run late: the date's whole 24 hours move later by this
 *  many minutes (Day 7 went out 1.5 hours late). */
const DELAYED_MINUTES: Record<string, number> = {
  '2026-12-21': 90,
};

/** Missions given extra time: they close this many minutes after their
 *  usual time (Day 6 got 1.5 more hours, until 1:30am ET, when Day 7 opens). */
const EXTENDED_MINUTES: Record<string, number> = {
  '2026-12-20': 90,
  '2026-12-24': 60,   // Day 10: one more hour, until 1am ET
};

/** A mission's 24 hours: midnight to midnight ET on its date (moved later
 *  for the dates in DELAYED_MINUTES, closing later for EXTENDED_MINUTES). */
export function missionWindow(isoDate: string): MissionWindow {
  const delay = (DELAYED_MINUTES[isoDate] ?? 0) * 60_000;
  const extra = (EXTENDED_MINUTES[isoDate] ?? 0) * 60_000;
  return {
    start: new Date(localMidnight(isoDate, MISSION_TIME_ZONE).getTime() + delay),
    end: new Date(localMidnight(addDays(isoDate, 1), MISSION_TIME_ZONE).getTime() + delay + extra),
  };
}

/** The bonus day: 24 hours from midnight ET on BONUS_DATE, when every
 *  earlier mission can be sent again (for the ones people missed). Time
 *  since BONUS_TIME_FROM counts (less any already sent with another
 *  mission, as always). */
export const BONUS_DATE = '2026-12-26';
const BONUS_TIME_FROM = '2026-12-15';

/** The bonus day's 24 hours. */
export function bonusWindow(): MissionWindow {
  return {
    start: localMidnight(BONUS_DATE, MISSION_TIME_ZONE),
    // extended by 12 hours: until noon ET on 27 December
    end: new Date(localMidnight(addDays(BONUS_DATE, 1), MISSION_TIME_ZONE).getTime() + 13.5 * 60 * 60_000),
  };
}

/** When a mission can be sent, and the time that counts for it: its own
 *  24 hours (missionWindow), or, once the bonus day has started (for the
 *  missions before it), from BONUS_TIME_FROM to the bonus day's end.
 *  (The calendar's doors and the Slack reminders still go by each
 *  mission's own day.) */
export function shipWindow(isoDate: string, now = new Date()): MissionWindow & { bonus: boolean } {
  const bonus = bonusWindow();
  if (isoDate < BONUS_DATE && now >= bonus.start) {
    return { start: localMidnight(BONUS_TIME_FROM, MISSION_TIME_ZONE), end: bonus.end, bonus: true };
  }
  return { ...missionWindow(isoDate), bonus: false };
}

/** Whether a submission was sent on the bonus day: its time runs to the
 *  bonus day's end (a mission's own day always ends before it starts). A
 *  submission sent back for changes and sent again keeps its own day. */
export const sentOnBonusDay = (s: { windowEnd: Date }) => s.windowEnd > bonusWindow().start;

export type WindowState = 'upcoming' | 'open' | 'closed';

/** Sending a project still works this long after a mission closes, for
 *  anyone who was mid-way through the form at midnight. Nothing on the site
 *  mentions it: countdowns, the "closed" banner and the Submit buttons all
 *  go by midnight. */
export const SUBMIT_GRACE_MS = 30 * 60_000;

/** One-off extra time on top of the grace, keyed by when the mission
 *  closes (ISO). Day 4 (closing midnight ET 18 Dec): 30 more minutes, so
 *  until 01:00 ET, for people whose Lapse processing ran late. */
const EXTRA_GRACE_MS: Record<string, number> = {
  '2026-12-18T05:00:00.000Z': 30 * 60_000,
  // Day 4 (closing midnight ET 19 Dec): until 02:00 ET
  '2026-12-19T05:00:00.000Z': 90 * 60_000,
};

/** When sending stops (midnight plus the grace, plus any one-off extra). */
export const submitsUntil = (w: MissionWindow) =>
  new Date(w.end.getTime() + SUBMIT_GRACE_MS + (EXTRA_GRACE_MS[w.end.toISOString()] ?? 0));

/** Whether a mission has one-off extra time (announced, so its Submit
 *  buttons stay on through it). */
export const hasExtraGrace = (w: MissionWindow) => w.end.toISOString() in EXTRA_GRACE_MS;

/** Whether a project can be sent now: open, or in the quiet grace after. */
export function acceptingSubmissions(w: MissionWindow, now = new Date()): boolean {
  return now >= w.start && now < submitsUntil(w);
}

export function windowState(w: MissionWindow, now = new Date()): WindowState {
  if (now < w.start) return 'upcoming';
  if (now >= w.end) return 'closed';
  return 'open';
}

/** The date ("2026-12-15") the clocks in `timeZone` show at that instant. */
export function localDate(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

/** When the clocks in `timeZone` read `hour`:00 during a mission's 24
 *  hours (the first time, if a clock change makes it twice), or null if
 *  they don't. */
export function localHourInWindow(w: MissionWindow, hour: number, timeZone: string): Date | null {
  const first = localDate(w.start, timeZone);
  for (const date of [first, addDays(first, 1)]) {
    const at = localClock(date, hour, timeZone);
    if (at >= w.start && at < w.end) return at;
  }
  return null;
}
