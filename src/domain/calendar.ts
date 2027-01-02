/** The zone of a building that has no other value. The migration has the same default. */
export const DEFAULT_TIME_ZONE = "America/Chicago";

/** True for a name of the IANA time zone database, for example "America/Chicago". */
export function isTimeZone(name: string): boolean {
  // `Intl` also accepts an offset such as "+05:00". An offset does not know the summer time.
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }) instanceof Intl.DateTimeFormat;
  } catch {
    return false;
  }
}

/** The calendar date of a moment in a time zone: YYYY-MM-DD. Text order equals date order. */
export function calendarDate(moment: Date, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = new Map(format.formatToParts(moment).map(({ type, value }) => [type, value]));
  return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`;
}

/** The calendar date a number of days later. "2026-06-28" and 30 give "2026-07-28". */
export function addDays(date: string, days: number): string {
  const moment = new Date(`${date}T00:00:00.000Z`);
  moment.setUTCDate(moment.getUTCDate() + days);
  return moment.toISOString().slice(0, 10);
}

/** "2026-12-28" gives "December 28". */
export function monthAndDay(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
  }).format(new Date(`${date}T00:00:00.000Z`));
}
