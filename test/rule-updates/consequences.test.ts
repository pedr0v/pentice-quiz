import { describe, expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import { replaced, ruleUpdatesApp, texts } from "../support/rule-updates.ts";

/*
 * One test for each consequence of the five filters. A booking has a pending update if it has a
 * delivery, its stay is not over, a rule changed since the delivery, each of these rules has an
 * audience, and one of them applies to the booking.
 */

const PRICE = ["**$18 per night**", "**$22 per night**"] as const;
const QUIET = ["**10:00 PM to 8:00 AM**", "**9:00 PM to 8:00 AM**"] as const;

/** Harbor Lofts with three versions: A is the annex file, B has other quiet hours, C a third text. */
async function setup() {
  const app = await ruleUpdatesApp();
  const A = app.original;
  return {
    ...app,
    A,
    B: replaced(A, ...QUIET),
    C: replaced(A, QUIET[0], "**11:00 PM to 8:00 AM**"),
    price: replaced(A, ...PRICE),
    priceAndQuiet: replaced(replaced(A, ...PRICE), ...QUIET),
  };
}

test.each([
  ["format", (text: string) => text.replaceAll("**", "")],
  ["order", (text: string) => text.replace(/(## Noise[^]*?)(## Parking[^]*?)(?=## )/, "$2$1")],
  ["title", (text: string) => text.replace(/^# .*/m, "# Harbor Lofts: House Rules")],
  ["introduction", (text: string) => text.replace("five minutes", "ten minutes")],
  [
    "section of a sentence",
    (text: string) =>
      replaced(text, "- Lost key cards cost **$25** each.\n", "").replace(
        "## Trash and recycling\n\n",
        "$&- Lost key cards cost **$25** each.\n",
      ),
  ],
])("a change of the %s gives no update", async (_, edit) => {
  const { book, publish, updates, notice, A } = await setup();
  const token = await book("GUEST-1");
  expect(edit(A)).not.toBe(A);
  await publish(edit(A));
  expect(await updates()).toMatchObject({ review: [], waiting: [], ready: [] });
  expect(await notice(token)).toBeNull();
});

test("a capital letter in the name of a Wi-Fi network gives an update", async () => {
  const { book, publishReviewed, pending, A } = await setup();
  await book("GUEST-1");
  await publishReviewed(replaced(A, "HarborLofts-Guest", "harborlofts-guest"));
  expect(await pending()).toEqual(["GUEST-1"]);
});

test("the last delivery is A, and A comes back after B: no update", async () => {
  const { book, publishReviewed, pending, A, B } = await setup();
  await book("GUEST-1");
  await publishReviewed(B);
  expect(await pending()).toEqual(["GUEST-1"]);
  await publishReviewed(A);
  expect(await pending()).toEqual([]);
});

test("the last delivery is B, and A comes back: an update back to A, and then one to B", async () => {
  const { book, publishReviewed, pending, notice, gotIt, deliveries, A, B } = await setup();
  const token = await book("GUEST-1");
  await publishReviewed(B);
  await gotIt(token, (await notice(token))!.fingerprint);
  expect(await pending()).toEqual([]);

  // The guest got A before, with the link. The update back to A is still necessary.
  await publishReviewed(A);
  const back = (await notice(token))!;
  expect(texts(back.changes)).toEqual([
    [
      "Quiet hours are 9:00 PM to 8:00 AM every day.",
      "Quiet hours are 10:00 PM to 8:00 AM every day.",
    ],
  ]);
  await gotIt(token, back.fingerprint);
  expect(await pending()).toEqual([]);

  await publishReviewed(B);
  expect(await pending()).toEqual(["GUEST-1"]);
  const again = (await notice(token))!;
  await gotIt(token, again.fingerprint);
  expect(await notice(token)).toBeNull();
  expect(deliveries("GUEST-1")).toEqual(["message 1", "page 2", "page 1", "page 2"]);
});

test("two versions before a delivery give one update with the net change", async () => {
  const { book, publishReviewed, updates, B, C } = await setup();
  await book("GUEST-1");
  await publishReviewed(B);
  await publishReviewed(C);
  const { ready } = await updates();
  expect(ready.map(({ preview }) => texts(preview.changes))).toEqual([
    [
      [
        "Quiet hours are 10:00 PM to 8:00 AM every day.",
        "Quiet hours are 11:00 PM to 8:00 AM every day.",
      ],
    ],
  ]);
});

test("a booking with a first invite after the change gets no update", async () => {
  const { book, publishReviewed, pending, B } = await setup();
  await book("BEFORE");
  await publishReviewed(B);
  await book("AFTER");
  expect(await pending()).toEqual(["BEFORE"]);
});

test("a booking with unknown facts gets each change, and the update names the fact", async () => {
  const { book, publishReviewed, updates, priceAndQuiet } = await setup();
  await book("UNKNOWN");
  await book("CAR", { hasCar: "yes" });
  await publishReviewed(priceAndQuiet);
  expect(
    (await updates()).ready.map(({ booking, preview, unknownFacts }) => [
      booking.guestRef,
      preview.changes.length,
      unknownFacts,
    ]),
  ).toEqual([
    ["CAR", 2, []],
    ["UNKNOWN", 2, ["car"]],
  ]);
});

test("an unknown fact that puts no change in the update has no name there", async () => {
  const { book, publishReviewed, updates, B } = await setup();
  await book("UNKNOWN");
  await publishReviewed(B);
  expect((await updates()).ready).toMatchObject([{ unknownFacts: [] }]);
});

test("a booking without a car, a pet and children still gets a change for everyone", async () => {
  const { book, publishReviewed, pending, B } = await setup();
  await book("NO-FACTS", { hasCar: "no", hasPet: "no", hasChildren: "no" });
  await publishReviewed(B);
  expect(await pending()).toEqual(["NO-FACTS"]);
});

test("one version changes a parking price and the quiet hours: each guest gets their part", async () => {
  const { book, publishReviewed, updates, priceAndQuiet } = await setup();
  await book("CAR", { hasCar: "yes" });
  await book("NO-CAR", { hasCar: "no" });
  await publishReviewed(priceAndQuiet);
  const sections = (await updates()).ready.map(({ booking, preview }) => [
    booking.guestRef,
    preview.changes.map(({ now }) => now!.section),
  ]);
  expect(sections).toEqual([
    ["CAR", ["Noise", "Parking"]],
    ["NO-CAR", ["Noise"]],
  ]);
});

describe("the end of the stay", () => {
  test("is after today in the time zone of the building, not in UTC", async () => {
    const { book, publishReviewed, pending, clock, ops, path, B } = await setup();
    await book("TODAY", { departureDate: "2026-06-01" });
    await book("YESTERDAY", { departureDate: "2026-05-31" });
    // 21:00 in Chicago. The UTC date is already tomorrow.
    clock.now = new Date("2026-06-02T02:00:00.000Z");
    await publishReviewed(B);
    expect(await pending()).toEqual(["TODAY"]);
    await ops("PUT", `${path}/time-zone`, { timeZone: "Europe/Paris" });
    expect(await pending()).toEqual([]);
    await ops("PUT", `${path}/time-zone`, { timeZone: "America/Los_Angeles" });
    expect(await pending()).toEqual(["TODAY"]);
  });

  test("with a departure date does not depend on the link", async () => {
    const { book, publishReviewed, pending, wait, ops, B } = await setup();
    const stay = { departureDate: "2026-06-20" };
    await book("EXPIRED", { ...stay, expiresAt: "2026-06-01T13:00:00Z" });
    await book("REVOKED", stay);
    await book("OVER", { departureDate: "2026-05-30" });
    await ops("POST", "/api/invites/2/revoke");
    wait(24 * 60);
    await publishReviewed(B);
    expect(await pending()).toEqual(["EXPIRED", "REVOKED"]);
  });

  test("without a departure date, comes 30 days after the arrival if the link expired", async () => {
    const { book, publishReviewed, pending, clock, B } = await setup();
    // The link expires 30 days after its creation on June 1.
    await book("IN-HOUSE", { arrivalDate: "2026-06-28" });
    clock.now = new Date("2026-07-02T15:00:00.000Z");
    await publishReviewed(B);
    expect(await pending()).toEqual(["IN-HOUSE"]);
    // 21:00 of July 28 in Chicago, and then the next day there.
    clock.now = new Date("2026-07-29T02:00:00.000Z");
    expect(await pending()).toEqual(["IN-HOUSE"]);
    clock.now = new Date("2026-07-29T05:00:00.000Z");
    expect(await pending()).toEqual([]);
  });

  test("without a departure date, does not come before the arrival", async () => {
    const { book, publishReviewed, pending, clock, ops, B } = await setup();
    const expiresAt = "2026-06-01T12:00:30Z";
    await book("FUTURE-EXPIRED", { arrivalDate: "2026-06-10", expiresAt });
    await book("FUTURE-REVOKED", { arrivalDate: "2026-06-10" });
    await ops("POST", "/api/invites/2/revoke");
    await book("PAST-EXPIRED", { arrivalDate: "2026-05-01", expiresAt });
    await publishReviewed(B);
    expect(await pending()).toEqual(["FUTURE-EXPIRED", "FUTURE-REVOKED"]);
    clock.now = new Date("2026-06-11T12:00:00.000Z");
    expect(await pending()).toHaveLength(2);
  });

  test("without a departure date, comes when the booking has no active link", async () => {
    const { book, publishReviewed, pending, updates, wait, ops, B, C } = await setup();
    await book("ACTIVE", { arrivalDate: "2026-05-01" });
    await book("EXPIRED", { expiresAt: "2026-06-01T13:00:00Z" });
    await book("REVOKED");
    await book("RESENT");
    await book("RESENT");
    await ops("POST", "/api/invites/3/revoke");
    await ops("POST", "/api/invites/4/revoke");
    await publishReviewed(B);
    expect(await pending()).toEqual(["ACTIVE", "EXPIRED", "RESENT"]);
    wait(60);
    expect(await pending()).toEqual(["ACTIVE", "RESENT"]);
    // A booking with a stay that is over does not wait for the review.
    await ops("POST", "/api/invites/5/revoke");
    await ops("POST", "/api/invites/1/revoke");
    wait(1);
    await publishReviewed(C);
    expect(await updates()).toMatchObject({ review: [], waiting: [], ready: [] });
  });
});

test("a second invite for the same booking adds no delivery", async () => {
  const { book, publishReviewed, pending, deliveries, B } = await setup();
  await book("GUEST-1");
  await publishReviewed(B);
  // The resend does not tell the guest about the change.
  await book("GUEST-1");
  expect(deliveries("GUEST-1")).toEqual(["message 1"]);
  expect(await pending()).toEqual(["GUEST-1"]);
});

test("the notice of a second link starts at the first link, and its text says so", async () => {
  const { book, publishReviewed, notice, updates, wait, clock, B } = await setup();
  clock.now = new Date("2026-06-01T18:00:00.000Z");
  await book("GUEST-1");
  wait(8 * 24 * 60);
  const second = await book("GUEST-1");
  await publishReviewed(B);
  expect((await notice(second))!.since).toEqual({ channel: "message", date: "2026-06-01" });
  expect((await updates()).ready[0]!.text).toMatch(
    /since your link was first created on June 1\.\n/,
  );
});

test("the update stays pending when the guest opens the link and loads the page again", async () => {
  const { book, publishReviewed, pending, notice, call, deliveries, B } = await setup();
  const token = await book("GUEST-1");
  await publishReviewed(B);
  const first = await notice(token);
  await call("GET", "/api/rules", token);
  expect(await notice(token)).toEqual(first);
  expect(await pending()).toEqual(["GUEST-1"]);
  expect(deliveries("GUEST-1")).toEqual(["message 1"]);
});

test("the first visit after a change shows the date of the link", async () => {
  const { book, publishReviewed, notice, updates, wait, clock, B } = await setup();
  // 23:30 of May 31 in Chicago, and June 1 in UTC.
  clock.now = new Date("2026-06-01T04:30:00.000Z");
  const token = await book("GUEST-1");
  wait(3 * 24 * 60);
  await publishReviewed(B);
  expect((await notice(token))!.since).toEqual({ channel: "message", date: "2026-05-31" });
  expect((await updates()).ready[0]!.text).toMatch(
    /^Harbor Lofts: the house rules changed since your link was first created on May 31\.\n/,
  );
});

test("one rule without an audience holds the complete update", async () => {
  const { book, publish, publishReviewed, updates, pending, notice, decideAll, ...app } =
    await setup();
  const token = await book("GUEST-1", { hasCar: "no" });
  await publishReviewed(app.B);
  const before = (await notice(token))!;
  await publish(app.priceAndQuiet);

  // The guest has no car, and the change of the quiet hours has an audience. The list still waits.
  expect(await notice(token)).toBeNull();
  expect(await updates()).toMatchObject({ waiting: ["GUEST-1"], ready: [] });
  expect((await updates()).review.map(({ now }) => now!.section)).toEqual(["Parking"]);
  // No person can copy a text, and "Got it" from the old list hides nothing.
  expect((await app.copyText("GUEST-1", before.fingerprint)).status).toBe(409);
  expect((await app.gotIt(token, before.fingerprint)).status).toBe(409);

  await decideAll();
  expect(await pending()).toEqual(["GUEST-1"]);
  expect((await notice(token))!.changes).toHaveLength(1);
  expect(queryAll(app.deps.db, "SELECT id FROM rule_deliveries")).toHaveLength(1);
});

test("a rule that is gone also needs an audience, and it gives an update", async () => {
  const { book, publish, updates, decideAll, A } = await setup();
  await book("CAR", { hasCar: "yes" });
  await book("NO-CAR", { hasCar: "no" });
  await publish(replaced(A, "- Vehicles taller than **2.0 m** do not fit in the garage.\n", ""));
  expect(await updates()).toMatchObject({
    review: [{ before: { section: "Parking", audience: null }, now: null }],
    waiting: ["CAR", "NO-CAR"],
  });
  await decideAll();
  const { ready } = await updates();
  expect(ready.map(({ booking, text }) => [booking.guestRef, text])).toEqual([
    [
      "CAR",
      "Harbor Lofts: the house rules changed since your link was first created on June 1.\n\n" +
        "Parking\nNo longer a rule: Vehicles taller than 2.0 m do not fit in the garage.\n\n" +
        "Your link shows the current house rules.",
    ],
  ]);
});

test("a fact that changes after a delivery does not bring back an earlier change", async () => {
  const { book, publishReviewed, pending, change, notice, gotIt, priceAndQuiet } = await setup();
  const token = await book("GUEST-1", { hasCar: "no" });
  await publishReviewed(priceAndQuiet);
  await gotIt(token, (await notice(token))!.fingerprint);
  await change("GUEST-1", { hasCar: "yes" });
  expect(await pending()).toEqual([]);
});
