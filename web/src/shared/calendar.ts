type MonthStyle = "long" | "short";

const format = (month: MonthStyle, year?: "numeric") =>
  new Intl.DateTimeFormat("en-US", { month, day: "numeric", year, timeZone: "UTC" });

const FORMATS = { long: format("long"), short: format("short") };
const WITH_YEAR = format("short", "numeric");

const parse = (date: string) => new Date(`${date}T00:00:00Z`);

/**
 * The month and the day of a calendar date (YYYY-MM-DD). The date has no time zone, so the time zone
 * of the browser must not change it.
 */
export const calendarDay = (date: string, month: MonthStyle = "long"): string =>
  FORMATS[month].format(parse(date));

/** The same with the year: "Jan 4, 2027". */
export const calendarDayAndYear = (date: string): string => WITH_YEAR.format(parse(date));
