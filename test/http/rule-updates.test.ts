import { describe, expect, test } from "vitest";
import { getBuilding } from "../../src/db/buildings.ts";
import { queryAll } from "../../src/db/database.ts";
import { listRulesWithoutSuggestion, saveSuggestions } from "../../src/rule-updates/audiences.ts";
import { replaced, ruleUpdatesApp, sideText, texts } from "../support/rule-updates.ts";

const PRICE = ["**$18 per night**", "**$22 per night**"] as const;
const QUIET = ["**10:00 PM to 8:00 AM**", "**9:00 PM to 8:00 AM**"] as const;
const NO_FINGERPRINT = "0".repeat(64);

/** Harbor Lofts. The versions are the annex file with another price, other quiet hours, or both. */
async function setup(env?: Record<string, string>) {
  const app = await ruleUpdatesApp("harbor-lofts", env);
  const price = replaced(app.original, ...PRICE);
  return {
    ...app,
    price,
    quiet: replaced(app.original, ...QUIET),
    priceAndQuiet: replaced(price, ...QUIET),
  };
}

/** A booking with a copied text for a version with other quiet hours. */
async function withHandoff() {
  const app = await setup();
  const token = await app.book("GUEST-1", { hasCar: "no" });
  await app.publishReviewed(app.quiet);
  const { fingerprint } = (await app.notice(token))!;
  const { status, body } = await app.copyText("GUEST-1", fingerprint);
  expect(status).toBe(201);
  return { ...app, token, fingerprint, handoff: body as { id: number; text: string } };
}

test("acceptance test 1: a dispatch that already happened", async () => {
  const { original, publishReviewed, updates, handoff, closeHandoff, deliveries, pending } =
    await withHandoff();
  expect(deliveries("GUEST-1")).toEqual(["message 1"]);
  // The person sent the text for B outside the app. Now A is the current version again.
  await publishReviewed(original);
  expect(await updates()).toMatchObject({ ready: [], handoffs: [{ id: handoff.id }] });

  const sent = await closeHandoff(handoff.id, "sent");
  expect(sent).toMatchObject({ status: 200, body: { deliveryId: expect.any(Number) } });
  expect(deliveries("GUEST-1")).toEqual(["message 1", "update 2"]);
  const { ready, handoffs, sent: log } = await updates();
  expect(handoffs).toEqual([]);
  expect(ready.map(({ preview }) => [preview.since, texts(preview.changes)])).toEqual([
    [
      { channel: "update", date: "2026-06-01" },
      [
        [
          "Quiet hours are 9:00 PM to 8:00 AM every day.",
          "Quiet hours are 10:00 PM to 8:00 AM every day.",
        ],
      ],
    ],
  ]);
  expect(ready[0]!.text).toContain("the house rules changed since our update on June 1.");
  expect(log).toMatchObject([{ guestRef: "GUEST-1", channel: "update" }]);
  expect(texts(log[0]!.changes)).toEqual([
    [
      "Quiet hours are 10:00 PM to 8:00 AM every day.",
      "Quiet hours are 9:00 PM to 8:00 AM every day.",
    ],
  ]);

  expect((await closeHandoff(handoff.id, "sent")).body).toEqual(sent.body);
  expect(deliveries("GUEST-1")).toHaveLength(2);
  expect(await pending()).toEqual(["GUEST-1"]);
});

test('acceptance test 2: "Got it" belongs to one list', async () => {
  const { book, publishReviewed, priceAndQuiet, notice, change, gotIt, deliveries } = await setup();
  const token = await book("GUEST-1", { hasCar: "no" });
  await publishReviewed(priceAndQuiet);
  const old = (await notice(token))!;
  expect(old.changes).toHaveLength(1);

  await change("GUEST-1", { hasCar: "yes" });
  const refused = await gotIt(token, old.fingerprint);
  expect(refused).toMatchObject({ status: 409, body: { error: { code: "rule_changes_moved" } } });
  const { ruleChanges } = refused.body.error.details;
  expect(ruleChanges.changes).toHaveLength(2);
  expect(ruleChanges).toEqual(await notice(token));
  expect(deliveries("GUEST-1")).toEqual(["message 1"]);

  for (let call = 1; call <= 2; call++) {
    expect(await gotIt(token, ruleChanges.fingerprint)).toMatchObject({
      status: 200,
      body: { ruleChanges: null },
    });
    expect(deliveries("GUEST-1")).toEqual(["message 1", "page 2"]);
  }
  // The old list is still not a retry.
  expect((await gotIt(token, old.fingerprint)).body.error.details).toEqual({ ruleChanges: null });
});

describe("acceptance test 3: the review comes first", () => {
  async function threeBookings() {
    // The fake environment has no API key.
    const app = await setup();
    const tokens = [
      await app.book("CAR", { hasCar: "yes", departureDate: "2026-06-20" }),
      await app.book("NO-CAR", { hasCar: "no", departureDate: "2026-06-20" }),
      await app.book("CHECKED-OUT", { hasCar: "yes", departureDate: "2026-05-31" }),
    ];
    await app.publish(app.price);
    const notices = () => Promise.all(tokens.map((token) => app.notice(token)));
    /** Stores one suggestion for each rule that the desk shows, also for a decided rule. */
    async function suggest(audience: "everyone" | "car") {
      const { review, decided } = await app.updates();
      const inReview = review.flatMap(({ before, now }) => [before!, now!]);
      const suggestions = [...inReview, ...decided].map(({ ruleKey }) => ({
        ruleKey,
        audience,
        model: "fake:model",
      }));
      saveSuggestions(app.deps.db, app.clock.now, 1, suggestions);
    }
    return { ...app, tokens, notices, suggest };
  }
  type App = Awaited<ReturnType<typeof threeBookings>>;

  /** The desk shows the change. No guest has a notice, and no person can copy a text. */
  async function expectReview({ updates, notices, copyText, deps }: App) {
    const { review, waiting, ready } = await updates();
    expect(review.map(({ before, now }) => [before!.audience, now!.audience])).toEqual([
      [null, null],
    ]);
    expect({ waiting, ready }).toEqual({ waiting: ["CAR", "NO-CAR"], ready: [] });
    expect(await notices()).toEqual([null, null, null]);
    for (const guestRef of ["CAR", "NO-CAR", "CHECKED-OUT"]) {
      const { status, body } = await copyText(guestRef, NO_FINGERPRINT);
      expect({ status, details: body.error.details }).toEqual({
        status: 409,
        details: { ruleChanges: null },
      });
    }
    expect(queryAll(deps.db, "SELECT id FROM rule_handoffs")).toEqual([]);
  }

  async function expectOneUpdate({ updates, notices }: App) {
    const { ready, waiting, review } = await updates();
    expect(ready.map(({ booking }) => booking.guestRef)).toEqual(["CAR"]);
    expect({ waiting, review }).toEqual({ waiting: [], review: [] });
    const [car, ...others] = await notices();
    expect(texts(car?.changes)).toHaveLength(1);
    expect(others).toEqual([null, null]);
  }

  test("without an API key", async () => {
    const app = await threeBookings();
    expect(app.deps.llm).toBeNull();
    await expectReview(app);
    await app.decideAll(() => "car");
    await expectOneUpdate(app);
  });

  test("with a suggestion before the decision, which decides nothing", async () => {
    const app = await threeBookings();
    await app.suggest("everyone");
    await expectReview(app);
    const { review } = await app.updates();
    expect(review[0]).toMatchObject({
      before: { suggestion: "everyone", audience: null },
      now: { suggestion: "everyone", audience: null },
    });
    await app.decideAll(() => "car");
    await expectOneUpdate(app);
  });

  test("with a suggestion that arrives after the decision", async () => {
    const app = await threeBookings();
    await app.decideAll(() => "car");
    const before = await app.updates();
    await app.suggest("everyone");
    await expectOneUpdate(app);
    expect(await app.updates()).toEqual(before);
  });
});

test("the complete path of a guest", async () => {
  const { book, publishReviewed, price, original, notice, gotIt, pending, wait, deliveries } =
    await setup();
  const token = await book("GUEST-1", { hasCar: "yes" });
  wait(24 * 60);
  await publishReviewed(price);

  const first = (await notice(token))!;
  expect(first.since).toEqual({ channel: "message", date: "2026-06-01" });
  expect(texts(first.changes)).toEqual([
    [expect.stringContaining("$18 per night"), expect.stringContaining("$22 per night")],
  ]);
  expect(await notice(token)).toEqual(first);
  expect(await pending()).toEqual(["GUEST-1"]);

  wait(24 * 60);
  for (let click = 1; click <= 2; click++) {
    expect(await gotIt(token, first.fingerprint)).toMatchObject({
      status: 200,
      body: { ruleChanges: null },
    });
  }
  expect(deliveries("GUEST-1")).toEqual(["message 1", "page 2"]);
  expect(await notice(token)).toBeNull();

  wait(24 * 60);
  await publishReviewed(original);
  const second = (await notice(token))!;
  expect(second.since).toEqual({ channel: "page", date: "2026-06-03" });
  expect(texts(second.changes)).toEqual([
    [expect.stringContaining("$22 per night"), expect.stringContaining("$18 per night")],
  ]);
  // A late retry of the first click changes nothing and returns the list that is current now.
  expect(await gotIt(token, first.fingerprint)).toMatchObject({
    status: 200,
    body: { ruleChanges: { fingerprint: second.fingerprint } },
  });
  expect(await pending()).toEqual(["GUEST-1"]);
  expect(deliveries("GUEST-1")).toHaveLength(2);
});

test("the guest sees the changes also when the quiz is not ready", async () => {
  const { book, publishReviewed, quiet, call, ops, path, gotIt } = await setup();
  const token = await book("GUEST-1");
  await publishReviewed(quiet);
  const { body: bank } = await ops("GET", `${path}/questions`);
  for (const { id } of bank.questions) {
    await ops("POST", `/api/questions/${id}/retire`, { reason: "test setup" });
  }
  const { body } = await call("GET", "/api/invite", token);
  expect(body).toMatchObject({ ready: false, ruleChanges: { changes: [{}] } });
  expect((await gotIt(token, body.ruleChanges.fingerprint)).status).toBe(200);
});

describe("the text of an update", () => {
  test("has the section, the new text and the old text of each change", async () => {
    const { book, publishReviewed, priceAndQuiet, updates, copyText } = await setup();
    await book("GUEST-1");
    await publishReviewed(
      replaced(
        replaced(
          priceAndQuiet,
          "- Parties and events are not allowed in any unit or on the roof terrace.\n",
          "",
        ),
        "## Trash",
        "- A broken window costs **$90**.\n\n## Trash",
      ),
    );
    const [update] = (await updates()).ready;
    expect(update!.text)
      .toBe(`Harbor Lofts: the house rules changed since your link was first created on June 1.

Noise
Now: Quiet hours are 9:00 PM to 8:00 AM every day.
Before: Quiet hours are 10:00 PM to 8:00 AM every day.

Parking
Now: A spot must be booked in advance and costs $22 per night; it is not included in the reservation.
In full: The building has 8 parking spots in the garage on level B1. A spot must be booked in advance and costs $22 per night; it is not included in the reservation.
Before: A spot must be booked in advance and costs $18 per night; it is not included in the reservation.

Deposits and damages
New rule: A broken window costs $90.

Guests and visitors
No longer a rule: Parties and events are not allowed in any unit or on the roof terrace.

Your link shows the current house rules.`);
    const { body } = await copyText("GUEST-1", update!.preview.fingerprint);
    expect(body).toEqual({ id: expect.any(Number), text: update!.text });
  });

  test("has the paragraph of a short sentence", async () => {
    const { book, publishReviewed, original, updates } = await ruleUpdatesApp("pine-court");
    await book("GUEST-1");
    await publishReviewed(replaced(original, "**1:00 PM** for **$50**", "**1:00 PM** for **$60**"));
    const [update] = (await updates()).ready;
    const [, change] = update!.text.split("\n\n");
    expect(change!.split("\n").slice(1)).toEqual([
      "Now: On Friday and Saturday it can be booked until 1:00 PM for $60, subject to the next arrival.",
      "In full: Late check-out is not available Sunday to Thursday. On Friday and Saturday it can be " +
        "booked until 1:00 PM for $60, subject to the next arrival.",
      "Before: On Friday and Saturday it can be booked until 1:00 PM for $50, subject to the next arrival.",
    ]);
  });

  test("has the paragraph of a new rule, not of a rule that is gone or of a very long one", async () => {
    const { book, publish, publishReviewed, updates } = await ruleUpdatesApp();
    const document = (...paragraphs: string[]) =>
      `# Oak\n\n## Pool\n\nAsk the front desk.\n\n${paragraphs.join("\n\n")}\n`;
    await publish(document("The sauna is hot. Children cannot use it."));
    await book("GUEST-1");
    const lines = async () =>
      (await updates()).ready[0]!.text.split("\n").filter((line) => line.startsWith("In full: "));
    // A hidden character or a line end of the source adds no line.
    await publishReviewed(document("The pool is\r\n\u2028deep. You can\u0085not dive in it."));
    expect(await lines()).toEqual([
      "In full: The pool is deep. You cannot dive in it.",
      "In full: The pool is deep. You cannot dive in it.",
    ]);
    const withLength = (length: number) => `The gym is new. X${"x".repeat(length - 18)}.`;
    await publishReviewed(document(withLength(500)));
    expect(new Set(await lines())).toEqual(new Set([`In full: ${withLength(500)}`]));
    await publishReviewed(document(withLength(501)));
    expect(await lines()).toEqual([]);
  });

  test("does not name the link if the booking has no active one", async () => {
    const { book, publishReviewed, quiet, updates, copyText, wait, ops } = await setup();
    const LINK = "Your link shows the current house rules.";
    const stay = { departureDate: "2026-06-20" };
    await book("ACTIVE", stay);
    await book("EXPIRES", { ...stay, expiresAt: "2026-06-01T13:00:00Z" });
    await book("REVOKED", stay);
    await ops("POST", "/api/invites/3/revoke");
    await publishReviewed(quiet);
    const ready = async () =>
      Object.fromEntries((await updates()).ready.map((item) => [item.booking.guestRef, item]));
    const before = await ready();
    expect(before["ACTIVE"]!.text.endsWith(`\n\n${LINK}`)).toBe(true);
    expect(before["EXPIRES"]!.text.endsWith(`\n\n${LINK}`)).toBe(true);
    const ends = /\nBefore: Quiet hours are 10:00 PM to 8:00 AM every day\.$/;
    expect(before["REVOKED"]!.text).toMatch(ends);

    wait(60);
    const { text, preview } = (await ready())["EXPIRES"]!;
    expect(text).toMatch(ends);
    expect((await copyText("EXPIRES", preview.fingerprint)).body.text).toBe(text);
    // The text of a handoff is the text of the copy time.
    const copied = (await copyText("ACTIVE", before["ACTIVE"]!.preview.fingerprint)).body.text;
    await ops("POST", "/api/invites/1/revoke");
    const { handoffs } = await updates();
    expect(handoffs.find(({ guestRef }) => guestRef === "ACTIVE")!.text).toBe(copied);
    expect(copied).toContain(LINK);
  });

  test("names the last check of the guest", async () => {
    const { book, publishReviewed, quiet, price, notice, gotIt, updates } = await setup();
    const token = await book("GUEST-1");
    await publishReviewed(quiet);
    await gotIt(token, (await notice(token))!.fingerprint);
    await publishReviewed(price);
    expect((await updates()).ready[0]!.text).toMatch(
      /^Harbor Lofts: the house rules changed since you last checked on June 1\.\n/,
    );
  });
});

describe("a handoff", () => {
  test("keeps the exact text and leaves the list of the ready updates", async () => {
    const { updates, handoff, notice, token, publishReviewed, priceAndQuiet, copyText } =
      await withHandoff();
    const before = await updates();
    expect(before.ready).toEqual([]);
    expect(before.handoffs).toMatchObject([{ ...handoff, guestRef: "GUEST-1" }]);
    // The guest still sees the notice, because nobody knows if the text went out.
    expect(await notice(token)).not.toBeNull();

    await publishReviewed(priceAndQuiet);
    const after = await updates();
    // The new price is for guests with a car, so the app would write the same text now.
    expect(after.handoffs).toEqual(before.handoffs);
    const again = await copyText("GUEST-1", (await notice(token))!.fingerprint);
    expect(again).toMatchObject({ status: 409, body: { error: { code: "handoff_open" } } });
  });

  test("is outdated after the building goes back to the older text", async () => {
    const { publishReviewed, original, quiet, updates } = await withHandoff();
    const state = async () => {
      const { handoffs } = await updates();
      expect(handoffs).toHaveLength(1);
      return handoffs[0];
    };
    expect(await state()).not.toHaveProperty("outdated");
    await publishReviewed(original);
    expect(await state()).toMatchObject({ outdated: true });
    // The same version comes back, so the copied list is the current one again.
    await publishReviewed(quiet);
    expect(await state()).not.toHaveProperty("outdated");
  });

  test("is outdated while a review holds the list, and after the guest selects Got it", async () => {
    const { publish, priceAndQuiet, gotIt, notice, token, updates, decideAll } =
      await withHandoff();
    await publish(priceAndQuiet);
    // The list of the booking waits for the review, so the copied text lacks a change.
    expect((await updates()).handoffs).toMatchObject([{ outdated: true }]);
    await decideAll();
    // The new price is for guests with a car, so this booking still gets the copied text.
    expect((await updates()).handoffs[0]).not.toHaveProperty("outdated");
    await gotIt(token, (await notice(token))!.fingerprint);
    expect((await updates()).handoffs).toMatchObject([{ outdated: true }]);
  });

  test("is outdated after the guest selects Got it for the same list", async () => {
    const { gotIt, token, fingerprint, updates } = await withHandoff();
    await gotIt(token, fingerprint);
    expect((await updates()).handoffs).toMatchObject([{ outdated: true }]);
  });

  test("records the sent text one time", async () => {
    const { handoff, closeHandoff, deliveries, pending, updates } = await withHandoff();
    const first = await closeHandoff(handoff.id, "sent");
    const second = await closeHandoff(handoff.id, "sent");
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(second.body).toEqual(first.body);
    expect(deliveries("GUEST-1")).toEqual(["message 1", "update 2"]);
    expect(await pending()).toEqual([]);
    expect((await updates()).handoffs).toEqual([]);
    expect(await closeHandoff(handoff.id, "discard")).toMatchObject({
      status: 409,
      body: { error: { code: "handoff_sent" } },
    });
  });

  test("records the sent text after the guest selected Got it for the same version", async () => {
    const { handoff, closeHandoff, gotIt, token, fingerprint, deliveries, pending } =
      await withHandoff();
    await gotIt(token, fingerprint);
    expect((await closeHandoff(handoff.id, "sent")).status).toBe(200);
    expect(deliveries("GUEST-1")).toEqual(["message 1", "page 2", "update 2"]);
    expect(await pending()).toEqual([]);
  });

  test("is the delivery of its list, so Got it for the same list adds no other one", async () => {
    const { handoff, closeHandoff, gotIt, token, fingerprint, deliveries } = await withHandoff();
    await closeHandoff(handoff.id, "sent");
    expect(await gotIt(token, fingerprint)).toMatchObject({
      status: 200,
      body: { ruleChanges: null },
    });
    expect(deliveries("GUEST-1")).toEqual(["message 1", "update 2"]);
  });

  describe("whose list grew after the copy", () => {
    /** A guest without a car. The text has the quiet hours, and the version also has a new price. */
    async function withShortText() {
      const app = await setup();
      const token = await app.book("GUEST-1", { hasCar: "no" });
      await app.publishReviewed(app.priceAndQuiet);
      const { fingerprint } = (await app.notice(token))!;
      const { id } = (await app.copyText("GUEST-1", fingerprint)).body;
      const parking = (await app.updates()).decided.filter(({ section }) => section === "Parking");
      const decideParking = (audience: string) =>
        app.ops("POST", `${app.path}/rule-audiences`, {
          decisions: parking.map(({ ruleKey }) => ({ ruleKey, audience })),
        });
      return { ...app, token, id: id as number, decideParking };
    }

    /** Marks the old text as sent, discards it, and sends the new one. Returns the notice after it. */
    async function resolveConflict(app: Awaited<ReturnType<typeof withShortText>>) {
      expect(await app.closeHandoff(app.id, "sent")).toMatchObject({
        status: 409,
        body: { error: { code: "delivery_conflict" } },
      });
      expect(app.deliveries("GUEST-1")).toEqual(["message 1"]);
      await app.closeHandoff(app.id, "discard");
      // The new text has the two changes.
      const [ready] = (await app.updates()).ready;
      expect(ready!.preview.changes).toHaveLength(2);
      const { id } = (await app.copyText("GUEST-1", ready!.preview.fingerprint)).body;
      expect((await app.closeHandoff(id, "sent")).status).toBe(200);
      return app.notice(app.token);
    }

    test("is a conflict after a changed fact, and no change is lost", async () => {
      const app = await withShortText();
      await app.change("GUEST-1", { hasCar: "yes" });
      expect(await resolveConflict(app)).toBeNull();
    });

    test("is a conflict after a changed audience, and no change is lost", async () => {
      const app = await withShortText();
      await app.decideParking("everyone");
      expect(await resolveConflict(app)).toBeNull();
    });

    test("is a conflict also if the building has another version now", async () => {
      const app = await withShortText();
      await app.change("GUEST-1", { hasCar: "yes" });
      await app.publishReviewed(app.original);
      expect((await app.closeHandoff(app.id, "sent")).body.error.code).toBe("delivery_conflict");
    });
  });

  test("whose list became shorter after the copy is no conflict", async () => {
    const app = await setup();
    const token = await app.book("GUEST-1", { hasCar: "yes" });
    await app.publishReviewed(app.priceAndQuiet);
    const { fingerprint } = (await app.notice(token))!;
    const { id } = (await app.copyText("GUEST-1", fingerprint)).body;
    await app.change("GUEST-1", { hasCar: "no" });
    expect((await app.closeHandoff(id, "sent")).status).toBe(200);
    expect(await app.notice(token)).toBeNull();
  });

  test("records nothing if another version came between the copy and the mark", async () => {
    const app = await withHandoff();
    const { handoff, closeHandoff, publishReviewed, gotIt, notice, token, deliveries } = app;
    // The list of this guest has one change more in the third version.
    await publishReviewed(replaced(app.quiet, "**$250 security deposit**", "**$300 deposit**"));
    await gotIt(token, (await notice(token))!.fingerprint);
    expect(await closeHandoff(handoff.id, "sent")).toMatchObject({
      status: 409,
      body: { error: { code: "delivery_conflict" } },
    });
    expect(deliveries("GUEST-1")).toEqual(["message 1", "page 3"]);
    expect((await app.updates()).handoffs).toHaveLength(1);
    expect((await closeHandoff(handoff.id, "discard")).status).toBe(200);
    expect((await app.updates()).handoffs).toEqual([]);
  });

  test("records nothing if the guest went to the version and back to the first one", async () => {
    const { handoff, closeHandoff, publishReviewed, gotIt, notice, original, ...app } =
      await withHandoff();
    await gotIt(app.token, app.fingerprint);
    await publishReviewed(original);
    await gotIt(app.token, (await notice(app.token))!.fingerprint);
    // The newest delivery has the version of the start, but it is another delivery.
    expect((await closeHandoff(handoff.id, "sent")).body.error.code).toBe("delivery_conflict");
    expect(app.deliveries("GUEST-1")).toEqual(["message 1", "page 2", "page 1"]);
  });

  test("closes with a discard, and the booking is ready again", async () => {
    const { handoff, closeHandoff, pending, deliveries, copyText, fingerprint, wait, deps } =
      await withHandoff();
    expect(await pending()).toEqual([]);
    expect(await closeHandoff(handoff.id, "discard")).toMatchObject({
      status: 200,
      body: { id: handoff.id, discarded: true },
    });
    const row = () => queryAll(deps.db, "SELECT * FROM rule_handoffs");
    const discarded = row();
    wait(5);
    expect((await closeHandoff(handoff.id, "discard")).status).toBe(200);
    expect(row()).toEqual(discarded);
    expect(await closeHandoff(handoff.id, "sent")).toMatchObject({
      status: 409,
      body: { error: { code: "handoff_discarded" } },
    });
    expect(deliveries("GUEST-1")).toEqual(["message 1"]);
    expect(await pending()).toEqual(["GUEST-1"]);
    expect((await copyText("GUEST-1", fingerprint)).body.id).not.toBe(handoff.id);
  });

  test("needs the current list, a known booking and a handoff of this building", async () => {
    const { copyText, closeHandoff, handoff, registerAnnex, ops } = await withHandoff();
    expect((await copyText("GUEST-9", NO_FINGERPRINT)).body.error.code).toBe("unknown_booking");
    await closeHandoff(handoff.id, "discard");
    const moved = await copyText("GUEST-1", NO_FINGERPRINT);
    expect(moved).toMatchObject({
      status: 409,
      body: {
        error: {
          code: "rule_changes_moved",
          details: { ruleChanges: { fingerprint: expect.any(String) } },
        },
      },
    });
    const { slug: other } = await registerAnnex("pine-court");
    for (const [id, action] of [
      [999, "sent"],
      [999, "discard"],
    ] as const) {
      expect(await closeHandoff(id, action)).toMatchObject({
        status: 404,
        body: { error: { code: "unknown_handoff" } },
      });
    }
    for (const action of ["sent", "discard"]) {
      const path = `/api/buildings/${other}/rule-updates/handoffs/${handoff.id}/${action}`;
      expect((await ops("POST", path)).status).toBe(404);
    }
    expect((await closeHandoff(0, "sent")).status).toBe(400);
  });
});

describe("the audience decisions", () => {
  async function inReview() {
    const app = await setup();
    const token = await app.book("GUEST-1", { hasCar: "no" });
    await app.publish(app.priceAndQuiet);
    const { review } = await app.updates();
    const sides = review
      .flatMap(({ before, now }) => [before!, now!])
      .map(({ ruleKey, fingerprint }) => ({ ruleKey, fingerprint }));
    const keys = sides.map(({ ruleKey }) => ruleKey);
    const decide = (decisions: { ruleKey: string; audience: string; fingerprint?: string }[]) =>
      app.ops("POST", `${app.path}/rule-audiences`, { decisions });
    return { ...app, token, keys, sides, decide };
  }

  test("one call stores the complete list, and the desk lists the decided rules", async () => {
    const { sides, decide, updates } = await inReview();
    const decisions = sides.map((side, index) => ({
      ...side,
      audience: index < 2 ? "everyone" : "car",
    }));
    expect(await decide(decisions)).toMatchObject({ status: 200, body: { decided: 4 } });
    const { decided, review } = await updates();
    expect(review).toEqual([]);
    expect(decided.map(({ section, audience }) => `${section} ${audience}`)).toEqual([
      "Noise everyone",
      "Noise everyone",
      "Parking car",
      "Parking car",
    ]);
    expect(decided[0]!.text).toMatch(/^Quiet hours are (9|10):00 PM/);
  });

  test("a wrong key stops the complete call", async () => {
    const { keys, sides, decide, updates } = await inReview();
    const good = sides.map((side) => ({ ...side, audience: "car" }));
    const unknown = { ruleKey: NO_FINGERPRINT, audience: "car" };
    expect(await decide([...good, unknown])).toMatchObject({
      status: 400,
      body: { error: { code: "unknown_rule" } },
    });
    // Without a fingerprint, a call only changes a decision that is there.
    expect(await decide([{ ruleKey: keys[0]!, audience: "car" }])).toMatchObject({
      status: 400,
      body: { error: { code: "unknown_rule" } },
    });
    expect((await updates()).decided).toEqual([]);
    for (const wrong of [
      [],
      [{ ruleKey: "x", audience: "car" }],
      [{ ruleKey: keys[0]!, audience: "smokers" }],
      [{ ruleKey: keys[0]!, audience: "car", fingerprint: "x" }],
      [
        { ruleKey: keys[0]!, audience: "car" },
        { ruleKey: keys[0]!, audience: "pet" },
      ],
    ]) {
      expect((await decide(wrong)).status).toBe(400);
    }
    expect((await updates()).decided).toEqual([]);
  });

  test("a change with one decided rule shows that decision and waits for the other rule", async () => {
    const { sides, decide, updates } = await inReview();
    await decide(sides.slice(1).map((side) => ({ ...side, audience: "everyone" })));
    expect(await updates()).toMatchObject({
      review: [{ before: { audience: null }, now: { audience: "everyone" } }],
      waiting: ["GUEST-1"],
    });
  });

  test("a new audience for the new text keeps the decision of the old text", async () => {
    const { book, publish, decideAll, updates, notice, gotIt, pending } = await setup();
    const fee = (who: string) => `# Oak\n\n## Fees\n\n- The fee of $40 is for ${who}.\n`;
    await publish("# Oak\n\n## Fees\n\n- Ask the front desk.\n");
    const token = await book("WALKER", { hasCar: "no" });
    // A person decides the old text for each guest.
    await publish(fee("each guest"));
    await decideAll(() => "everyone");
    await gotIt(token, (await notice(token))!.fingerprint);
    await publish(fee("each guest with a car"));
    const [change] = (await updates()).review;
    expect(change).toMatchObject({ before: { audience: "everyone" }, now: { audience: null } });
    await decideAll(() => "car");
    // The old text applied to this guest, so the guest must see that it is gone.
    expect(await pending()).toEqual(["WALKER"]);
    const { changes } = (await notice(token))!;
    expect(changes.map(({ before, now }) => [sideText(before), sideText(now)])).toEqual([
      ["The fee of $40 is for each guest.", "The fee of $40 is for each guest with a car."],
    ]);
    const { decided } = await updates();
    expect(decided.find(({ ruleKey }) => ruleKey === change!.before!.ruleKey)!.audience).toBe(
      "everyone",
    );
  });

  test("a second call with the same decision keeps its time", async () => {
    const { sides, decide, updates, wait } = await inReview();
    const decisions = sides.map((side) => ({ ...side, audience: "car" }));
    await decide(decisions);
    const { decided } = await updates();
    expect(decided).toHaveLength(4);
    wait(10);
    const again = sides.map(({ ruleKey }) => ({ ruleKey, audience: "car" }));
    expect((await decide(again)).body).toEqual({ decided: 4 });
    expect((await updates()).decided).toEqual(decided);
  });

  test("a decision that changes gives an open page a 409 and the current list", async () => {
    const { decideAll, decide, notice, token, gotIt, updates, deliveries } = await inReview();
    await decideAll();
    const open = (await notice(token))!;
    expect(open.changes).toHaveLength(1);
    const parking = (await updates()).decided.filter(({ section }) => section === "Parking");
    await decide(parking.map(({ ruleKey }) => ({ ruleKey, audience: "everyone" })));

    const { status, body } = await gotIt(token, open.fingerprint);
    expect(status).toBe(409);
    expect(body.error.details.ruleChanges.changes).toHaveLength(2);
    expect(deliveries("GUEST-1")).toEqual(["message 1"]);
  });

  test("the app does not ask again when the same text comes back", async () => {
    const { decideAll, publish, original, priceAndQuiet, updates, book } = await inReview();
    await decideAll();
    await publish(original);
    await book("GUEST-2");
    await publish(priceAndQuiet);
    expect(await updates()).toMatchObject({ review: [], waiting: [] });
    expect((await updates()).ready).toHaveLength(2);
  });

  test("the bookings of different versions share one review list", async () => {
    const { book, publish, original, updates, quiet, decideAll, pending } = await setup();
    await book("FIRST");
    await publish(quiet);
    await book("SECOND");
    await publish(replaced(original, QUIET[0], "**11:00 PM to 8:00 AM**"));
    const { review, waiting } = await updates();
    expect(waiting).toEqual(["FIRST", "SECOND"]);
    expect(review.map(({ before, now }) => [sideText(before), sideText(now)])).toEqual(
      ["10", "9"].map((hour) => [
        `Quiet hours are ${hour}:00 PM to 8:00 AM every day.`,
        "Quiet hours are 11:00 PM to 8:00 AM every day.",
      ]),
    );
    await decideAll();
    expect(await pending()).toEqual(["FIRST", "SECOND"]);
  });
});

describe("the suggestions", () => {
  test("are for the rules of the review list that have none", async () => {
    const { book, publish, priceAndQuiet, updates, deps, clock, ops, path } = await setup();
    const list = () => listRulesWithoutSuggestion(deps.db, clock.now, 1);
    await book("GUEST-1");
    expect(list()).toEqual([]);
    await publish(priceAndQuiet);
    const rules = list();
    expect(rules.map(({ section, text }) => [section, text.slice(0, 20)])).toEqual([
      ["Noise", "Quiet hours are 9:00"],
      ["Noise", "Quiet hours are 10:0"],
      ["Parking", "A spot must be booke"],
      ["Parking", "A spot must be booke"],
    ]);

    const [first, second, third] = rules;
    const suggest = (ruleKey: string, audience: "car" | "everyone", model = "fake:a") =>
      saveSuggestions(deps.db, clock.now, 1, [{ ruleKey, audience, model }]);
    suggest(first!.ruleKey, "everyone");
    suggest(first!.ruleKey, "car", "fake:b");
    suggest(NO_FINGERPRINT, "car");
    const { ruleKey, fingerprint } = (await updates()).review[0]!.before!;
    expect(ruleKey).toBe(second!.ruleKey);
    const decisions = [{ ruleKey, fingerprint, audience: "everyone" }];
    await ops("POST", `${path}/rule-audiences`, { decisions });
    suggest(second!.ruleKey, "car");
    expect(list()).toHaveLength(2);
    expect(list()).toContainEqual(third);
    expect((await updates()).review[0]).toMatchObject({
      now: { suggestion: "everyone", audience: null },
      before: { suggestion: null, audience: "everyone" },
    });
    expect(
      queryAll(deps.db, "SELECT suggested_model AS model FROM rule_audiences ORDER BY model DESC"),
    ).toEqual([{ model: "fake:a" }, { model: null }]);
  });
});

test("the calls need the token of their side", async () => {
  const { call, path, book } = await setup();
  const token = await book("GUEST-1");
  for (const [method, route] of [
    ["GET", "rule-updates"],
    ["GET", "bookings"],
    ["PUT", "bookings/GUEST-1"],
    ["PUT", "time-zone"],
    ["POST", "rule-audiences"],
    ["POST", "rule-updates/handoffs"],
    ["POST", "rule-updates/handoffs/1/sent"],
    ["POST", "rule-updates/handoffs/1/discard"],
  ] as const) {
    for (const wrong of [null, token]) {
      const body = method === "GET" ? undefined : {};
      const response = await call(method, `${path}/${route}`, wrong, body);
      expect(response.body.error.code).toBe("invalid_ops_token");
    }
  }
  const body = { fingerprint: NO_FINGERPRINT };
  expect((await call("POST", "/api/rule-changes/seen", null, body)).status).toBe(401);
  for (const wrong of [{}, { fingerprint: "x" }, { ...body, guestRef: "GUEST-2" }]) {
    expect((await call("POST", "/api/rule-changes/seen", token, wrong)).status).toBe(400);
  }
});

test("two buildings with the same guestRef have two bookings", async () => {
  const { book, publishReviewed, quiet, notice, pending, registerAnnex, ops, gotIt } =
    await setup();
  const { slug: other, source } = await registerAnnex("pine-court");
  const token = await book("GUEST-1");
  const { body } = await ops("POST", `/api/buildings/${other}/invites`, { guestRef: "GUEST-1" });
  const otherToken = new URL(body.url).hash.slice(1);
  await publishReviewed(quiet);
  expect(await notice(otherToken)).toBeNull();

  const { fingerprint } = (await notice(token))!;
  expect((await gotIt(otherToken, fingerprint)).status).toBe(409);
  expect(await pending()).toEqual(["GUEST-1"]);

  // A decision for one building is no decision for the other one.
  source.markdown = `${source.markdown}\nQuiet hours are 9:00 PM to 8:00 AM every day.\n`;
  await ops("POST", `/api/buildings/${other}/refresh`);
  const { body: view } = await ops("GET", `/api/buildings/${other}/rule-updates`);
  expect(view).toMatchObject({ waiting: ["GUEST-1"], decided: [], review: [{ before: null }] });
});

test("a version with one rule text two times gives one change", async () => {
  const { book, publishReviewed, original, notice, deps } = await setup();
  const token = await book("GUEST-1");
  const rule = "- No candles in the unit.\n";
  await publishReviewed(
    `${replaced(original, "## Noise\n\n", `## Noise\n\n${rule}`).trim()}\n${rule}`,
  );
  expect(texts((await notice(token))?.changes)).toEqual([[null, "No candles in the unit."]]);
  // One of the two goes. The rule is still there, so nothing changed for the guest.
  const before = getBuilding(deps.db, 1).currentDocumentId;
  await publishReviewed(replaced(original, "## Noise\n\n", `## Noise\n\n${rule}`));
  expect(getBuilding(deps.db, 1).currentDocumentId).not.toBe(before);
  expect(texts((await notice(token))?.changes)).toEqual([[null, "No candles in the unit."]]);
});
