import { expect, test } from "vitest";
import { addDays, calendarDate, isTimeZone, monthAndDay } from "../../src/domain/calendar.ts";

test("one moment has another date in another time zone", () => {
  const moment = new Date("2026-06-02T02:00:00.000Z");
  expect(calendarDate(moment, "America/Chicago")).toBe("2026-06-01");
  expect(calendarDate(moment, "UTC")).toBe("2026-06-02");
  expect(calendarDate(new Date("2026-06-01T20:00:00.000Z"), "Asia/Tokyo")).toBe("2026-06-02");
});

test("the date follows the summer time of the zone", () => {
  expect(calendarDate(new Date("2026-12-28T05:30:00.000Z"), "America/Chicago")).toBe("2026-12-27");
  expect(calendarDate(new Date("2026-07-28T05:30:00.000Z"), "America/Chicago")).toBe("2026-07-28");
});

test.each(["America/Chicago", "America/Sao_Paulo", "Asia/Kolkata", "UTC"])(
  "%s is a time zone",
  (name) => {
    expect(isTimeZone(name)).toBe(true);
  },
);

test.each(["Mars/Base", "Chicago", "+05:00", "-03", "", " ", "America/Chicago; DROP"])(
  "%j is no time zone",
  (name) => {
    expect(isTimeZone(name)).toBe(false);
  },
);

test("a date in a text has the month and the day", () => {
  expect(monthAndDay("2026-12-28")).toBe("December 28");
  expect(monthAndDay("2027-01-04")).toBe("January 4");
});

test("a number of days goes across the end of a month and a year", () => {
  expect(addDays("2026-06-28", 30)).toBe("2026-07-28");
  expect(addDays("2027-12-31", 60)).toBe("2028-02-29");
});
