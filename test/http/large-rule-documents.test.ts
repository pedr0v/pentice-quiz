import { describe, expect, test } from "vitest";
import { queryOne } from "../../src/db/database.ts";
import type { RuleUpdatesView } from "../../src/rule-updates/contract.ts";
import {
  findPreview,
  findRuleUpdates,
  MAX_DELIVERED_VERSIONS,
} from "../../src/rule-updates/previews.ts";
import { cpuMs } from "../support/cpu-time.ts";
import { ruleUpdatesApp, sideText } from "../support/rule-updates.ts";

/*
 * The source of the house rules controls their size. The server has one thread, so each request waits
 * while it compares two versions. Each document here is within the limits of `register.ts`.
 */

const MAX_FIRST_MS = 300;
// A later call reads the kept comparison. A slow CI machine needs about 22 ms for the two reads.
const MAX_LATER_MS = 100;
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
  "a new name for each section": (version) =>
    sections(85, (part) =>
      lines(8, (item) => `- ${words(12, (word) => `w${word}`)} ${part}.${item}v${version}`),
    ).replace(/## Part/g, `## Version ${version} part`),
  "a new name for one section in which each rule is similar": (version) =>
    sections(90, (part) =>
      lines(part === 0 ? 150 : 6, (item) => `- a b c d e f g h i ${part}.${item}v${version}`),
    ).replace("## Part 0", `## Version ${version}`),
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
    expect(compareForGuest() + compareForDesk()).toBeLessThan(MAX_LATER_MS);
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
    expect(compareForGuest() + compareForDesk()).toBeLessThan(MAX_LATER_MS);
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

/** Alternating marks of two classes. The normalization sorts each run, and that needs quadratic time. */
const combiningMarks = (version: number) =>
  sections(7, (part) =>
    lines(7, (item) => `- Rule ${part}.${item}v${version} a${"\u0301\u0316".repeat(980)}`),
  );

describe("a document that needs a long time for its size", () => {
  test("with long runs of combining marks is fast, and it keeps 4 marks of each run", async () => {
    const { compareForGuest, updates } = await setup(combiningMarks(1), combiningMarks(2));
    expect(compareForGuest()).toBeLessThan(MAX_FIRST_MS);
    const [first] = (await updates()).review;
    expect(sideText(first!.now)!.match(/\p{M}/gu)).toHaveLength(4);
  });

  test("with long code marks is fast", async () => {
    const document = (version: number) =>
      sections(1, () => `${lines(70, () => `${"~".repeat(1985)}\`\n`)}\n\n- v${version}`);
    const { compareForGuest } = await setup(document(1), document(2));
    expect(compareForGuest()).toBeLessThan(MAX_FIRST_MS);
  });

  test("with one very large section is refused before the work", async () => {
    const document = (version: number) =>
      sections(1, () =>
        lines(110, (item) => `- ${words(300, (word) => `w${word}`)} ${item}v${version}`),
      );
    const { compareForGuest, updates } = await setup(document(1), document(2));
    expect(compareForGuest()).toBeLessThan(MAX_FIRST_MS);
    expect((await updates()).tooManyRules).toBe(true);
  });
});

describe("a building with many delivered versions", () => {
  /** Each version has one booking. The last version has none. */
  async function withVersions(count: number, document: (version: number) => string) {
    const app = await ruleUpdatesApp();
    for (let version = 1; version <= count; version++) {
      await app.publish(document(version));
      await app.book(`GUEST-${String(version).padStart(3, "0")}`);
    }
    await app.publish(document(count + 1));
    const { db } = app.deps;
    const read = () => {
      const start = cpuMs();
      findRuleUpdates(db, app.clock.now, 1);
      return cpuMs() - start;
    };
    return { ...app, read };
  }

  test("20 hostile versions do not block the first desk read", async () => {
    const { read } = await withVersions(20, combiningMarks);
    expect(read()).toBeLessThan(2000);
    expect(read()).toBeLessThan(100);
  });

  test("the desk compares the newest versions, and the next read uses the results", async () => {
    const document = WITHIN_LIMITS["a change of ten words in each rule"]!;
    const { read, updates, deps, clock } = await withVersions(110, document);
    read();
    expect(read()).toBeLessThan(300);
    // The guests of the other versions read their pages. Their results do not remove the ones of the desk.
    for (let version = 1; version <= 110; version++) {
      const guestRef = `GUEST-${String(version).padStart(3, "0")}`;
      findPreview(deps.db, clock.now, { buildingId: 1, guestRef });
    }
    expect(read()).toBeLessThan(300);
    const view = await updates();
    expect(view.tooManyRules).toBe(true);
    expect(view.waiting).toHaveLength(110);
  });

  test("more versions than the limit: the newest ones get their updates first", async () => {
    const document = (version: number) => sections(1, () => `The code is ${version}.`);
    const { updates, decideAll } = await withVersions(MAX_DELIVERED_VERSIONS + 2, document);
    await decideAll(() => "everyone");
    const { ready, waiting, tooManyRules } = await updates();
    expect(tooManyRules).toBe(true);
    expect(waiting).toEqual(["GUEST-001", "GUEST-002"]);
    expect(ready).toHaveLength(MAX_DELIVERED_VERSIONS);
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
