import { describe, expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import { ruleUpdatesApp } from "../support/rule-updates.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

const EMPTY = {
  arrivalDate: null,
  departureDate: null,
  hasCar: "unknown",
  hasPet: "unknown",
  hasChildren: "unknown",
};

describe("the booking of an invite", () => {
  test("gets its fields from the call, and a later call changes only the fields it has", async () => {
    const { ops, path } = await ruleUpdatesApp();
    const invite = async (fields: object) =>
      (await ops("POST", `${path}/invites`, { guestRef: "bk-1", ...fields })).body.booking;
    const stay = { arrivalDate: "2026-06-10", departureDate: "2026-06-12" };
    expect(await invite({ ...stay, hasCar: "yes" })).toEqual({
      ...EMPTY,
      ...stay,
      guestRef: "BK-1",
      hasCar: "yes",
    });
    const changed = { ...EMPTY, guestRef: "BK-1", arrivalDate: null, departureDate: "2026-06-12" };
    expect(await invite({ arrivalDate: null, hasPet: "no" })).toEqual({
      ...changed,
      hasCar: "yes",
      hasPet: "no",
    });
    const { body } = await ops("GET", `${path}/invites`);
    expect(body.invites).toHaveLength(2);
    for (const { booking } of body.invites) {
      expect(booking).toEqual({ ...changed, hasCar: "yes", hasPet: "no" });
    }
  });

  test.each([
    ["a day that is not in the calendar", { departureDate: "2027-02-30" }],
    ["another date form", { departureDate: "30/02/2027" }],
    ["a date with a time", { arrivalDate: "2027-02-01T10:00:00Z" }],
    ["an arrival after the departure", { arrivalDate: "2027-02-02", departureDate: "2027-02-01" }],
    ["an unknown value of a fact", { hasCar: "maybe" }],
    ["a fact without a value", { hasCar: null }],
    ["an unknown field", { hasBoat: "yes" }],
  ])("%s gives 400 and stores nothing", async (_, fields) => {
    const { ops, path, deps } = await ruleUpdatesApp();
    const response = await ops("POST", `${path}/invites`, { guestRef: "BK-1", ...fields });
    expect(response).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    for (const table of ["invites", "bookings", "rule_deliveries"]) {
      expect(queryAll(deps.db, `SELECT 1 FROM ${table}`)).toEqual([]);
    }
  });
});

describe("the bookings of a building", () => {
  test("are in the order of their code", async () => {
    const { ops, path, book } = await ruleUpdatesApp();
    await book("BK-2");
    await book("BK-1", { hasCar: "no" });
    await book("BK-2");
    expect((await ops("GET", `${path}/bookings`)).body).toEqual({
      bookings: [
        { ...EMPTY, guestRef: "BK-1", hasCar: "no" },
        { ...EMPTY, guestRef: "BK-2" },
      ],
    });
  });

  test("change with PUT, and a field that the call leaves out stays", async () => {
    const { ops, path, book } = await ruleUpdatesApp();
    await book("BK-1", { departureDate: "2026-06-12", hasCar: "yes" });
    const put = (input: object, guestRef = "bk-1") =>
      ops("PUT", `${path}/bookings/${guestRef}`, input);
    const stored = { ...EMPTY, guestRef: "BK-1", departureDate: "2026-06-12", hasCar: "yes" };
    expect(await put({})).toMatchObject({ status: 200, body: stored });
    expect((await put({ hasChildren: "yes" })).body).toEqual({ ...stored, hasChildren: "yes" });
    // The check of the two dates uses the stored departure.
    expect((await put({ arrivalDate: "2026-06-13" })).status).toBe(400);
    expect((await put({ arrivalDate: "2026-06-12" })).status).toBe(200);
    expect((await put({ departureDate: null })).body.departureDate).toBeNull();
    expect((await put({ departureDate: "2026-02-29" })).status).toBe(400);
    expect((await put({ guestRef: "BK-2" })).status).toBe(400);
    expect(await put({}, "BK-9")).toMatchObject({
      status: 404,
      body: { error: { code: "unknown_booking" } },
    });
    expect((await put({}, "b")).status).toBe(400);
  });

  test("do not include the booking of another building", async () => {
    const { ops, book, registerAnnex } = await ruleUpdatesApp();
    await book("BK-1");
    const { slug } = await registerAnnex("pine-court");
    expect((await ops("GET", `/api/buildings/${slug}/bookings`)).body).toEqual({ bookings: [] });
    expect((await ops("PUT", `/api/buildings/${slug}/bookings/BK-1`, {})).status).toBe(404);
  });
});

describe("the time zone of a building", () => {
  const MARKDOWN = "# Oak House\n\n## Bikes\n\nNo bikes.";

  test("comes from DEFAULT_TIME_ZONE", async () => {
    const { url } = await startSource(MARKDOWN);
    expect((await testApp().register(url)).body.timeZone).toBe("America/Chicago");
    const app = testApp({ env: { DEFAULT_TIME_ZONE: "America/Sao_Paulo" } });
    expect((await app.register(url)).body.timeZone).toBe("America/Sao_Paulo");
  });

  test("comes from the call, and a refresh keeps it", async () => {
    const { ops } = testApp();
    const { url } = await startSource(MARKDOWN);
    const register = (body: object) => ops("POST", "/api/buildings", { url, ...body });
    expect(await register({ timeZone: "Asia/Tokyo" })).toMatchObject({
      status: 201,
      body: { timeZone: "Asia/Tokyo" },
    });
    expect((await ops("POST", "/api/buildings/oak-house/refresh")).body.timeZone).toBe(
      "Asia/Tokyo",
    );
    expect((await register({})).body.timeZone).toBe("Asia/Tokyo");
    // The URL is of a known building. The call names a zone, so the zone changes.
    expect(await register({ timeZone: "Europe/Lisbon" })).toMatchObject({
      status: 200,
      body: { timeZone: "Europe/Lisbon" },
    });
  });

  test("changes with PUT", async () => {
    const { ops, path } = await ruleUpdatesApp();
    const put = (body: object) => ops("PUT", `${path}/time-zone`, body);
    expect(await put({ timeZone: "America/New_York" })).toMatchObject({
      status: 200,
      body: { slug: "harbor-lofts", timeZone: "America/New_York" },
    });
    for (const timeZone of ["Mars/Base", "", "+05:00", 5, null, undefined]) {
      expect(await put({ timeZone })).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request" } },
      });
    }
    const { body } = await ops("GET", "/api/buildings");
    expect(body.buildings).toMatchObject([{ timeZone: "America/New_York" }]);
    expect((await ops("GET", `${path}/rule-updates`)).body.timeZone).toBe("America/New_York");
    expect((await ops("PUT", "/api/buildings/no/time-zone", {})).status).toBe(404);
  });

  test("an unknown zone registers no building", async () => {
    const { ops } = testApp();
    const { url } = await startSource(MARKDOWN);
    const body = { url, timeZone: "Mars/Base" };
    expect((await ops("POST", "/api/buildings", body)).status).toBe(400);
    expect((await ops("GET", "/api/buildings")).body).toEqual({ buildings: [] });
  });
});
