import type { BookingView } from "../../../src/rule-updates/contract.ts";
import { calendarDay, calendarDayAndYear } from "../shared/calendar.ts";

const TIME = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const DAY_AND_YEAR = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

/** The number of midnights between the two dates, in the time zone of the browser. */
function daysBetween(from: Date, to: Date): number {
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((midnight(to).getTime() - midnight(from).getTime()) / 86_400_000);
}

/** "today", "yesterday", "tomorrow" or "Dec 12". */
export function dayOf(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const near: Record<number, string> = { [-1]: "yesterday", 0: "today", 1: "tomorrow" };
  const isThisYear = date.getFullYear() === now.getFullYear();
  return near[daysBetween(now, date)] ?? (isThisYear ? DAY : DAY_AND_YEAR).format(date);
}

/** "today, 9:42 AM" or "Dec 12, 6:02 AM". */
export const momentOf = (iso: string, now = new Date()): string =>
  `${dayOf(iso, now)}, ${TIME.format(new Date(iso))}`;

/** "in 4 minutes" for the next hour, then the moment. */
export function nextRunOf(iso: string, now = new Date()): string {
  const minutes = Math.round((new Date(iso).getTime() - now.getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes === 1) return "in 1 minute";
  return minutes < 60 ? `in ${minutes} minutes` : momentOf(iso, now);
}

/** "Jan 4 to Jan 8", or the part that operations know. */
export function stayOf({ arrivalDate, departureDate }: BookingView, now = new Date()): string {
  const day = (date: string) =>
    Number(date.slice(0, 4)) === now.getFullYear()
      ? calendarDay(date, "short")
      : calendarDayAndYear(date);
  if (arrivalDate && departureDate) return `${day(arrivalDate)} to ${day(departureDate)}`;
  if (arrivalDate) return `From ${day(arrivalDate)}`;
  return departureDate ? `Until ${day(departureDate)}` : "No dates";
}
