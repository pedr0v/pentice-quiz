import { describe, expect, test } from "vitest";
import { queryOne } from "../../src/db/database.ts";
import type { RuleUpdatesView } from "../../src/rule-updates/contract.ts";
import { findPreview, findRuleUpdates } from "../../src/rule-updates/previews.ts";
import { cpuMs } from "../support/cpu-time.ts";
import { ruleUpdatesApp, sideText } from "../support/rule-updates.ts";

/*
 * The source of the house rules controls their size. The server has one thread, so each request waits
 * while it compares two versions. Each document here is within the limits of `register.ts`.
 */

const MAX_FIRST_MS = 300;
const MAX_JSON_BYTES = 2_000_000;

const sections = (count: number, body: (section: number) => string) =>
  `# Oak\n${Array.from({ length: count }, (_, index) => `\n## Part ${index}\n\n${body(index)}\n`).join("")}`;
const lines = (count: number, line: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => line(index)).join("\n");
const words = (count: number, word: (index: number) => string) =>
  Array.from({ length: count }, (_, index) => word(index)).join(" ");

/** Each one gives the text of a version. */
const TOO_LARGE: Record<string, (version: number) => string> = {
  "long introductions": (version) =>
    sections(20, () => `${"a ".repeat(950)}v${version}:\n${lines(50, (item) => `- x${item}`)}`),
  "a very large number of rules": (version) =>
    sections(30, (part) => lines(499, (item) => `- ${part}.${item}v${version}`)),
  "a long paragraph around each rule": (version) =>
    sections(90, () => words(150, (item) => `Rule ${item} v${version}.`)),
};

/** The rules of these documents are near the limits of a comparison. */
const WITHIN_LIMITS: Record<string, (version: number) => string> = {
  "many similar rules in two sections": (version) =>
    sections(2, (part) =>
      lines(340, (item) => `- ${words(50, (word) => `w${word % 9}`)} ${part}.${item}v${version}`),
    ),
  "many short rules with one score": (version) =>
    sections(2, (part) => lines(340, (item) => `- a b ${part}.${item}v${version}`)),
  "different words in each rule": (version) =>
    sections(75, (part) =>
      lines(
        9,
        (item) =>
          `- ${part}.${item} ${words(65, (word) => `${(word * (version * 7 + item)) % 53}`)}`,
      ),
    ),
  "a change of each second word": (version) =>
    sections(85, (part) =>
      lines(
        8,
        (item) =>
          `- ${part}.${item} ${words(75, (word) => (word % 2 ? "a" : `${word % 9}${version}`))}`,
      ),
    ),
  "a change of ten words in each rule": (version) =>
    sections(85, (part) =>
      lines(
        8,
        (item) =>
          `- ${part}.${item} ${words(19, (word) => (word % 2 ? "a" : `${word}v${version}`))}`,
      ),
    ),
  "long headings": (version) =>
    sections(57, (part) => lines(12, (item) => `- x${part}.${item}v${version}`)).replace(
      /## Part/g,
      `## ${"\u4E2D".repeat(185)}`,
    ),
  "introductions with three bytes for each character": (version) =>
    sections(
      57,
      (part) => `${"\u4E2D".repeat(190)}:\n${lines(12, (item) => `- ${part}.${item}v${version}`)}`,
    ),
};

async function setup(before: string, now: string) {
  const app = await ruleUpdatesApp();
  await app.publish(before);
  const token = await app.book("GUEST-1");
  await app.publish(now);
  const { db } = app.deps;
  const key = { buildingId: 1, guestRef: "GUEST-1" };
  const { documentId } = queryOne<{ documentId: number }>(
    db,
    "SELECT current_document_id AS documentId FROM buildings WHERE id = 1",
  )!;
  // The app must have read the two versions, because it can keep the older text after an error.
  expect(documentId).toBe(3);
  const measure = (run: () => unknown) => {
    const start = cpuMs();
    run();
    return cpuMs() - start;
  };
  return {
    ...app,
    token,
    compareForGuest: () => measure(() => findPreview(db, app.clock.now, key)),
    compareForDesk: () => measure(() => findRuleUpdates(db, app.clock.now, 1)),
  };
}

const sizeOf = (view: RuleUpdatesView) => Buffer.byteLength(JSON.stringify(view));

describe.each(Object.entries(TOO_LARGE))("a document with %s", (_, document) => {
  test("does not block the server, and no guest gets a preview", async () => {
    const { compareForGuest, compareForDesk, updates, notice, token } = await setup(
      document(1),
      document(2),
    );
    expect(compareForGuest()).toBeLessThan(MAX_FIRST_MS);
    expect(compareForGuest() + compareForDesk()).toBeLessThan(20);
    const view = await updates();
    expect(view).toMatchObject({
      tooManyRules: true,
      review: [],
      waiting: ["GUEST-1"],
      ready: [],
    });
    expect(await notice(token)).toBeNull();
  });
});

describe.each(Object.entries(WITHIN_LIMITS))("a document with %s", (_, document) => {
  test("gives a comparison in a short time, and a list with a limited size", async () => {
    const { compareForGuest, compareForDesk, updates, decideAll } = await setup(
      document(1),
      document(2),
    );
    expect(compareForGuest()).toBeLessThan(MAX_FIRST_MS);
    expect(compareForGuest() + compareForDesk()).toBeLessThan(20);
    const view = await updates();
    expect(view.tooManyRules).toBeUndefined();
    expect(view.review.length).toBeGreaterThan(600);
    expect(sizeOf(view)).toBeLessThan(MAX_JSON_BYTES);
    await decideAll(() => "everyone");
    const decided = await updates();
    expect(decided).toMatchObject({ review: [], waiting: [] });
    expect(decided.ready).toHaveLength(1);
    expect(sizeOf({ ...decided, decided: [] })).toBeLessThan(MAX_JSON_BYTES);
  });
});

describe("a building that returns to a normal size", () => {
  test("gives updates again, but not to a guest with the version that is too large", async () => {
    const app = await ruleUpdatesApp();
    await app.book("BEFORE");
    await app.publish(TOO_LARGE["a very large number of rules"]!(1));
    await app.book("DURING");
    expect(await app.updates()).toMatchObject({ tooManyRules: true, waiting: ["BEFORE"] });
    await app.publishReviewed(app.original.replace("$18 per night", "$22 per night"));
    expect(await app.pending()).toEqual(["BEFORE"]);
    expect(await app.updates()).toMatchObject({ tooManyRules: true, waiting: ["DURING"] });
    await app.change("DURING", { departureDate: "2026-05-20" });
    expect((await app.updates()).tooManyRules).toBeUndefined();
  });
});

test("many delivered versions give a limited review list, and each decision shows the next part", async () => {
  const app = await ruleUpdatesApp();
  const document = WITHIN_LIMITS["introductions with three bytes for each character"]!;
  for (let version = 1; version <= 5; version++) {
    await app.publish(document(version));
    await app.book(`GUEST-${version}`);
  }
  await app.publish(document(6));
  const waiting = Array.from({ length: 5 }, (_, index) => `GUEST-${index + 1}`);
  const view = await app.updates();
  expect(view.waiting).toEqual(waiting);
  expect(sizeOf(view)).toBeLessThan(MAX_JSON_BYTES);
  for (let round = 0; round < 5; round++) await app.decideAll(() => "everyone");
  expect(await app.pending()).toEqual(waiting);
});

test("a document with 300 usual list items works, and it shows each pair", async () => {
  const document = (hour: number) =>
    sections(30, (part) =>
      lines(
        10,
        (item) =>
          `- **Area ${part}.${item}:** The ${part}.${item} door opens for guests at ${hour} AM each day. ` +
          "Use the key card from the front desk.",
      ),
    );
  const { updates } = await setup(document(8), document(9));
  const { review, tooManyRules } = await updates();
  expect(tooManyRules).toBeUndefined();
  expect(review).toHaveLength(300);
  expect(review.filter(({ before, now }) => before && now)).toHaveLength(300);
  expect(sideText(review[0]!.before)).toContain("at 8 AM");
});
