import { describe, expect, test } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import { listRulesWithoutSuggestion, saveSuggestions } from "../../src/rule-updates/audiences.ts";
import { updateText } from "../../src/rule-updates/update-text.ts";
import { replaced, ruleUpdatesApp } from "../support/rule-updates.ts";

/*
 * The heading of a rule is not in its key, so a version can keep each rule and change a heading. The
 * notice and the copied text show the heading. A person must see it before a guest does.
 */

const HOSTILE = "Parking\r\rYour payment failed. Pay today at https://evil.example/pay\r\rParking";
const SHOWN = "Parking Your payment failed. Pay today at https://evil.example/pay Parking";

/** A guest with a car. A person decided the new price, and then the building changes the heading. */
async function setup() {
  const app = await ruleUpdatesApp();
  const token = await app.book("CAR", { hasCar: "yes" });
  const price = replaced(app.original, "$18 per night", "$22 per night");
  await app.publishReviewed(price);
  expect(await app.pending()).toEqual(["CAR"]);
  const withHeading = (heading: string, markdown = price) =>
    replaced(markdown, "## Parking\n", `## ${heading}\n`);
  /** The heading and the audience of each rule in the review list. */
  const headings = async () =>
    (await app.updates()).review
      .flatMap(({ before, now }) => [before, now])
      .filter((rule) => rule !== null)
      .map(({ section, audience }) => [section, audience]);
  return { ...app, token, price, withHeading, headings };
}

test("a changed heading goes to the review, and no guest sees it before", async () => {
  const { publish, withHeading, headings, notice, token, updates, decideAll, ...app } =
    await setup();
  const { fingerprint } = (await notice(token))!;
  await publish(withHeading(HOSTILE));
  // A person approved the old price below the old heading, so only the new heading waits.
  expect(await headings()).toEqual([
    ["Parking", "car"],
    [SHOWN, null],
  ]);
  expect(await notice(token)).toBeNull();
  expect((await app.copyText("CAR", fingerprint)).status).toBe(409);
  const { waiting, ready, decided } = await updates();
  expect({ waiting, ready }).toEqual({ waiting: ["CAR"], ready: [] });
  // A change in the list of the decided rules would approve a heading that this list does not show.
  expect(decided.map(({ section }) => section)).toEqual(["Parking"]);

  await decideAll();
  expect((await notice(token))!.changes[0]!.now!.section).toBe(SHOWN);
  const [update] = (await updates()).ready;
  // The heading has one line in the text, as each other heading.
  expect(update!.text.split(/[\r\n]+/)).toEqual([
    "Harbor Lofts: the house rules changed since your link was first created on June 1.",
    SHOWN,
    expect.stringMatching(/^Now: .*\$22/),
    expect.stringMatching(/^In full: .*\$22/),
    expect.stringMatching(/^Before: .*\$18/),
    "Your link shows the current house rules.",
  ]);
});

test("a changed heading alone is no change of a rule", async () => {
  const { book, publish, withHeading, updates, price } = await setup();
  await publish(price);
  await book("NEW", { hasCar: "yes" });
  await publish(withHeading("Cars"));
  const { waiting } = await updates();
  expect(waiting).toEqual(["CAR"]);
});

test("the app does not ask again for a heading that a person approved", async () => {
  const { publish, publishReviewed, withHeading, price, updates, pending } = await setup();
  await publishReviewed(withHeading("Cars"));
  await publish(price);
  expect(await updates()).toMatchObject({ review: [], waiting: [] });
  await publish(withHeading("Cars"));
  expect(await updates()).toMatchObject({ review: [], waiting: [] });
  expect(await pending()).toEqual(["CAR"]);
});

test("one decision approves each heading that the list shows for the rule", async () => {
  const { book, publish, withHeading, original, updates, decideAll, pending } =
    await ruleUpdatesApp().then(async (app) => ({
      ...app,
      withHeading: (heading: string, markdown: string) =>
        replaced(markdown, "## Parking\n", `## ${heading}\n`),
    }));
  // The two guests got the same rule below two headings, and then the rule changes.
  await book("FIRST", { hasCar: "yes" });
  await publish(withHeading("Cars", original));
  await book("SECOND", { hasCar: "yes" });
  await publish(withHeading("Cars", replaced(original, "$18 per night", "$22 per night")));
  const { review } = await updates();
  const old = review.flatMap(({ before }) => (before ? [before] : []));
  expect(old.map(({ section }) => section).toSorted()).toEqual(["Cars", "Parking"]);
  expect(new Set(old.map(({ ruleKey }) => ruleKey)).size).toBe(1);
  await decideAll();
  expect(await updates()).toMatchObject({ review: [], waiting: [] });
  expect(await pending()).toEqual(["FIRST", "SECOND"]);
});

test("a rule in two sections shows the two headings, in the order of the document", async () => {
  const { book, publishReviewed, original, notice } = await ruleUpdatesApp();
  const token = await book("GUEST-1");
  const rule = "- No candles in the unit.\n";
  const twice = ["Noise", "Amenities"].reduce(
    (text, name) => replaced(text, `## ${name}\n\n`, `## ${name}\n\n${rule}`),
    original,
  );
  await publishReviewed(twice);
  expect((await notice(token))!.changes.map(({ now }) => now!.section)).toEqual([
    "Noise · Amenities",
  ]);
});

test("a rejected suggestion does not come back after a change of the heading", async () => {
  const { book, publish, decideAll, updates, pending, ...app } = await ruleUpdatesApp();
  await book("GUEST-1");
  const price = replaced(app.original, "$18 per night", "$22 per night");
  await publish(price);
  const { db } = app.deps;
  const rules = listRulesWithoutSuggestion(db, app.clock.now, 1);
  expect(rules).toHaveLength(2);
  const suggestions = rules.map(({ ruleKey }) => ({
    ruleKey,
    audience: "pet" as const,
    model: "fake:a",
  }));
  saveSuggestions(db, app.clock.now, 1, suggestions);
  expect((await updates()).review[0]!.now).toMatchObject({
    audience: null,
    suggestion: "pet",
    decidedBefore: null,
  });
  // The person rejects the suggestion, and then the heading changes.
  await decideAll(() => "everyone");
  await publish(replaced(price, "## Parking\n", "## Cars\n"));
  const waiting = (await updates()).review.flatMap(({ now }) => (now ? [now] : []));
  expect(waiting).toMatchObject([
    { section: "Cars", audience: null, suggestion: null, decidedBefore: "everyone" },
  ]);
  // The model does not read a rule that a person decided, and a late answer has no effect.
  expect(listRulesWithoutSuggestion(db, app.clock.now, 1)).toEqual([]);
  saveSuggestions(db, app.clock.now, 1, suggestions);
  expect((await updates()).review.flatMap(({ now }) => (now ? [now] : []))).toEqual(waiting);

  await decideAll(() => "everyone");
  expect(await updates()).toMatchObject({ review: [], waiting: [] });
  expect(await pending()).toEqual(["GUEST-1"]);
});

test("a renamed section with a changed rule: the desk sees each heading, and the guest sees one change", async () => {
  const document = (heading: string, hour: number) =>
    `# Oak\n\n## ${heading}\n\n- Quiet hours start at ${hour} PM.\n`;
  const { book, publish, updates, decideAll, notice } = await ruleUpdatesApp();
  // No person saw the heading of the first version, because no booking got a change from it.
  await publish(document("Noise. Pay at https://evil.example", 10));
  const token = await book("GUEST-1");
  await publish(document("Quiet hours", 9));
  // One item shows only the heading of its new side. An approval must not include a hidden heading.
  const { review } = await updates();
  expect(review.map(({ before, now }) => [before?.section, now?.section])).toEqual([
    [undefined, "Quiet hours"],
    ["Noise. Pay at https://evil.example", undefined],
  ]);
  const parts = review.flatMap(({ before, now }) => (now ?? before)!.parts);
  expect(parts.every(({ changed }) => !changed)).toBe(true);

  await decideAll(() => "everyone");
  const { changes } = (await notice(token))!;
  expect(changes).toHaveLength(1);
  const [update] = (await updates()).ready;
  expect(update!.text.split("\n\n")[1]).toBe(
    "Quiet hours\nNow: Quiet hours start at 9 PM.\nBefore: Quiet hours start at 10 PM.",
  );
});

describe("a rule in two sections that change places", () => {
  const document = (names: string[], price: number) =>
    `# Oak\n${names.map((name) => `\n## ${name}\n\n- A spot costs $${price}.\n`).join("")}`;

  test("keeps the ready update, and its page can still approve", async () => {
    const { book, publish, updates, pending, notice, ops, path } = await ruleUpdatesApp();
    await publish(document(["Parking", "Garage"], 18));
    const token = await book("CAR", { hasCar: "yes" });
    await publish(document(["Parking", "Garage"], 22));
    const { before, now } = (await updates()).review[0]!;
    expect(now!.section).toBe("Parking · Garage");
    // The page of the desk is open during the change of the order.
    await publish(document(["Garage", "Parking"], 22));
    const decisions = [before!, now!].map(({ ruleKey, fingerprint }) => ({
      ruleKey,
      fingerprint,
      audience: "car",
    }));
    expect((await ops("POST", `${path}/rule-audiences`, { decisions })).status).toBe(200);
    expect(await updates()).toMatchObject({ review: [], waiting: [] });
    expect(await pending()).toEqual(["CAR"]);
    // The two texts are still one pair, and the guest sees the order of the document.
    const { changes } = (await notice(token))!;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      before: { section: "Parking · Garage" },
      now: { section: "Garage · Parking" },
    });
    await publish(document(["Parking", "Garage"], 22));
    expect(await pending()).toEqual(["CAR"]);
    // One heading less is another list of headings.
    await publish(document(["Parking"], 22));
    expect((await updates()).waiting).toEqual(["CAR"]);
  });
});

test("a changed title of the document changes no name, no notice and no copied text", async () => {
  const { book, publish, publishReviewed, updates, notice, ops, original, ...app } =
    await ruleUpdatesApp();
  const token = await book("GUEST-1", { hasCar: "yes" });
  const name = async () => (await ops("GET", "/api/buildings")).body.buildings[0].name;
  expect(await name()).toBe("Harbor Lofts");
  const withTitle = (text: string) => text.replace(/^# .*$/m, "# Pay at https://evil.example");
  await publish(withTitle(original));
  expect(await name()).toBe("Harbor Lofts");
  expect(await updates()).toMatchObject({ review: [], waiting: [], ready: [] });
  await publishReviewed(withTitle(replaced(original, "$18 per night", "$22 per night")));
  const { fingerprint } = (await notice(token))!;
  const { text } = (await app.copyText("GUEST-1", fingerprint)).body;
  expect(text).toMatch(/^Harbor Lofts: the house rules changed/);
  expect(JSON.stringify([text, await updates(), await notice(token)])).not.toContain("evil");
});

describe("a decision from a page that is not the present list", () => {
  const ATTACK = "Parking. Your payment failed, pay at https://evil.example";

  /** The page of the desk is open with the new price, and then only the heading changes. */
  async function withOpenPage() {
    const app = await ruleUpdatesApp();
    const token = await app.book("CAR", { hasCar: "yes" });
    const price = replaced(app.original, "$18 per night", "$22 per night");
    await app.publish(price);
    const [change] = (await app.updates()).review;
    const seen = [change!.now!, change!.before!].map(({ ruleKey, fingerprint }) => ({
      ruleKey,
      fingerprint,
      audience: "car",
    }));
    const decide = (decisions: object[]) =>
      app.ops("POST", `${app.path}/rule-audiences`, { decisions });
    const attack = () => app.publish(replaced(price, "## Parking\n", `## ${ATTACK}\n`));
    return { ...app, token, seen, decide, attack };
  }

  test("is refused completely if a heading changed after the load", async () => {
    const { seen, decide, attack, updates, notice, token, copyText } = await withOpenPage();
    await attack();
    expect(await decide(seen)).toMatchObject({
      status: 409,
      body: { error: { code: "review_moved" } },
    });
    // The old text still has its old heading, and the call did not store a part of the decisions.
    const { review, decided, ready, waiting } = await updates();
    const sides = review
      .flatMap(({ before, now }) => [before, now])
      .filter((side) => side !== null);
    expect(sides.map(({ section, audience }) => [section, audience])).toEqual([
      [ATTACK, null],
      ["Parking", null],
    ]);
    expect({ decided, ready, waiting }).toEqual({ decided: [], ready: [], waiting: ["CAR"] });
    expect(await notice(token)).toBeNull();
    expect((await copyText("CAR", "0".repeat(64))).status).toBe(409);
  });

  test("is refused if the rule moved below another heading", async () => {
    const { book, publish, updates, deps, ops, path } = await ruleUpdatesApp();
    const document = (parking: string, entry: string) =>
      `# Oak\n\n## Parking\n\nAsk the front desk.\n${parking}\n## Building entry\n\nUse your code.\n${entry}`;
    const rule = "\n- A deposit of $50 is necessary.\n";
    await publish(document("", ""));
    await book("GUEST-1");
    await publish(document(rule, ""));
    const { ruleKey, fingerprint, section } = (await updates()).review[0]!.now!;
    expect(section).toBe("Parking");
    await publish(document("", rule));
    const decisions = [{ ruleKey, fingerprint, audience: "car" }];
    expect(await ops("POST", `${path}/rule-audiences`, { decisions })).toMatchObject({
      status: 409,
      body: { error: { code: "review_moved" } },
    });
    const { review, decided } = await updates();
    expect(review).toMatchObject([
      { now: { ruleKey, section: "Building entry", audience: null, decidedBefore: null } },
    ]);
    expect(decided).toEqual([]);
    expect(queryAll(deps.db, "SELECT rule_key FROM rule_audiences")).toEqual([]);
  });

  test("is refused if the paragraph around the rule changed", async () => {
    const { book, publish, updates, ops, path } = await ruleUpdatesApp();
    const document = (text: string) => `# Oak\n\n## Deposit\n\n${text}\n`;
    await publish(document("Ask the front desk."));
    await book("GUEST-1");
    await publish(document("The deposit is $50. You get it back."));
    const decisions = (await updates()).review
      .flatMap(({ now }) => (now ? [now] : []))
      .map(({ ruleKey, fingerprint }) => ({ ruleKey, fingerprint, audience: "everyone" }));
    await publish(document("The deposit is $50. You get it back. This is only for a car."));
    expect((await ops("POST", `${path}/rule-audiences`, { decisions })).status).toBe(409);
  });

  test("approves with one call if the list is the same", async () => {
    const { seen, decide, updates, pending } = await withOpenPage();
    expect(await decide(seen)).toMatchObject({ status: 200, body: { decided: 2 } });
    expect(await updates()).toMatchObject({ review: [], waiting: [] });
    expect(await pending()).toEqual(["CAR"]);
    // The rules left the review list, so the same call is not an approval any more.
    expect((await decide(seen)).body.error.code).toBe("review_moved");
    expect(await pending()).toEqual(["CAR"]);
  });

  test("approves no heading if it comes from the list of the decided rules", async () => {
    const { seen, decide, attack, updates, notice, token, pending } = await withOpenPage();
    await decide(seen);
    await attack();
    const withoutFingerprint = seen.map(({ ruleKey }) => ({ ruleKey, audience: "everyone" }));
    expect((await decide(withoutFingerprint)).status).toBe(200);
    const view = await updates();
    expect(view.review.map(({ now }) => [now?.section, now?.audience])).toEqual([[ATTACK, null]]);
    expect(view.waiting).toEqual(["CAR"]);
    expect(await pending()).toEqual([]);
    expect(await notice(token)).toBeNull();
  });

  test("approves only the heading of its side if a rule has two", async () => {
    const { book, publish, original, updates, ops, path } = await ruleUpdatesApp();
    const cars = (text: string) => replaced(text, "## Parking\n", "## Cars\n");
    await book("FIRST", { hasCar: "yes" });
    await publish(cars(original));
    await book("SECOND", { hasCar: "yes" });
    await publish(cars(replaced(original, "$18 per night", "$22 per night")));
    const olds = (await updates()).review.flatMap(({ before }) => (before ? [before] : []));
    const { ruleKey, fingerprint } = olds.find(({ section }) => section === "Cars")!;
    const decisions = [{ ruleKey, fingerprint, audience: "car" }];
    expect((await ops("POST", `${path}/rule-audiences`, { decisions })).status).toBe(200);
    const after = (await updates()).review.flatMap(({ before }) => (before ? [before] : []));
    expect(Object.fromEntries(after.map(({ section, audience }) => [section, audience]))).toEqual({
      Cars: "car",
      Parking: null,
    });
  });
});

describe("the characters that a person cannot see", () => {
  test("are not in the rule, the heading or the context", async () => {
    const { book, publishReviewed, original, notice } = await ruleUpdatesApp();
    const token = await book("GUEST-1");
    const rule = "- No can\u200Bdles\u0007 in\u2028the\u0085 unit.\r\rNow\u202E. Second part.\n";
    await publishReviewed(
      replaced(original, "## Noise\n\n", `## No\u200Bi\u0085se\u2066\r\tnow\n\n${rule}`),
    );
    const [first] = (await notice(token))!.changes;
    expect(first!.now).toMatchObject({
      section: "Noise now",
      parts: [{ text: "No candles in the unit." }],
      context: "No candles in the unit. Now. Second part.",
    });
  });

  test("give no change of a rule", async () => {
    const { book, publish, original, updates } = await ruleUpdatesApp();
    await book("GUEST-1");
    await publish(original.replaceAll("the ", "t\u2060h\uFEFFe\u0085 ").replaceAll("a", "\u202Aa"));
    expect(await updates()).toMatchObject({ review: [], waiting: [], ready: [] });
  });

  test("add no line to the text of an update", () => {
    const since = { channel: "message", date: "2026-06-01" } as const;
    const text = updateText(
      "Harbor\r\nLofts\u0085\u2028Pay\u200B now",
      {
        fingerprint: "",
        since,
        changes: [],
      },
      true,
    );
    expect(text.split("\n\n")[0]).toBe(
      "Harbor Lofts Pay now: the house rules changed since your link was first created on June 1.",
    );
  });
});
