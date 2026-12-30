import { expect, test } from "vitest";
import { execute, queryAll } from "../../src/db/database.ts";
import { enqueue } from "../../src/jobs/queue.ts";
import { fakeClient, isVerifierRequest, lastMessage } from "../support/fake-llm.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];
/** A name without a digit, because gate 3 compares the numbers. */
const nameOf = (index: number) =>
  index
    .toString(8)
    .replace(/\d/g, (digit) => `${WORDS[+digit]} `)
    .trim();
const markdownOf = (count: number) =>
  `# Oak House\n${Array.from({ length: count }, (_, index) => {
    const name = nameOf(index);
    return `\n## Room ${name}\n\nThe ${name} door is red. The ${name} gate is blue.\n`;
  }).join("")}`;

/** Writes two questions for each section. `isRejected` names the sections that never get one. */
function setup(
  isRejected: (section: string) => boolean,
  {
    copies = () => 1,
    isDown = () => false,
  }: { copies?: (section: string) => number; isDown?: (sections: string[]) => boolean } = {},
) {
  const asked: string[] = [];
  const client = fakeClient((request) => {
    const message = lastMessage(request);
    if (isVerifierRequest(request)) {
      const [, section, thing] = /Question: Which color has the (.*) (door|gate)[ ?]/.exec(
        message,
      )!;
      const color = thing === "door" ? "Red" : "Blue";
      const options = [...message.matchAll(/^\d: (.*)$/gm)].map(([, text]) => text);
      return JSON.stringify({ supported: isRejected(section!) ? [] : [options.indexOf(color)] });
    }
    const sections = [...message.matchAll(/ name="Room ([^"]*)">/g)].map(([, name]) => name!);
    asked.push(...sections);
    if (isDown(sections)) return new Error("The provider is down");
    const questions = sections.flatMap((section) =>
      Array.from({ length: copies(section) }, (_, copy) => "?".repeat(copy + 1)).flatMap((end) => [
        {
          section: `Room ${section}`,
          prompt: `Which color has the ${section} door ${end}`,
          options: ["Red", "Green", "White", "Blue"],
          correct: [0],
          quotes: [`The ${section} door is red.`],
        },
        {
          section: `Room ${section}`,
          prompt: `Which color has the ${section} gate ${end}`,
          options: ["Red", "Green", "White", "Blue"],
          correct: [3],
          quotes: [`The ${section} gate is blue.`],
        },
      ]),
    );
    return JSON.stringify({ questions });
  });
  const app = testApp({ client });
  const register = async (count: number) =>
    app.register((await startSource(markdownOf(count))).url);
  const run = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      app.wait(1);
      await app.runDueJobs();
    }
  };
  const sectionsWithTwo = () =>
    queryAll<{ section: string }>(
      app.deps.db,
      "SELECT section FROM questions GROUP BY section HAVING count(*) = 2",
    ).length;
  return { ...app, client, asked, register, run, sectionsWithTwo };
}

test("sections that never get a question do not use the calls of the other sections", async () => {
  const rejected = new Set(Array.from({ length: 44 }, (_, index) => nameOf(index)));
  const app = setup((section) => rejected.has(section));
  await app.register(100);
  await app.run(20);
  // A run without a limit needs 225 calls. Each of the two stops repeats one generator call.
  expect(app.client.requests).toHaveLength(227);
  expect(app.sectionsWithTwo()).toBe(56);
  expect(new Set(app.asked).size).toBe(100);
  // The daily rule applies to the sections that still lack questions.
  expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded", attempts: 3 }]);
  await app.run(12 * 60);
  expect(app.client.requests).toHaveLength(227);
});

test("a batch that needs more calls than one run does not stop the other sections", async () => {
  const app = setup((section) => section === nameOf(0), {
    copies: (section) => (section === nameOf(0) ? 200 : 1),
  });
  await app.register(8);
  await app.run(10);
  expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded" }]);
  expect(app.asked.slice(0, 8)).toEqual(Array.from({ length: 8 }, (_, index) => nameOf(index)));
  expect(app.sectionsWithTwo()).toBeGreaterThanOrEqual(4);
});

test("a higher target for a retake does not use the tries of the default target", async () => {
  const app = setup((section) => section === nameOf(0));
  await app.register(4);
  const before = app.asked.length;
  const { db, now } = app.deps;
  // The default job failed later, so its tries are still open.
  db.exec("DROP TRIGGER generation_runs_closed_is_immutable");
  db.exec("UPDATE generation_runs SET status = 'failed'");
  // Only this section had no try with the default target.
  execute(db, "DELETE FROM generation_tries WHERE section = :section", {
    section: `Room ${nameOf(1)}`,
  });
  enqueue(db, now(), {
    kind: "generate_questions",
    payload: { documentId: 1, strategy: "by_section", questionsPerSection: 4 },
    dedupeKey: "retake",
  });
  await app.runDueJobs();
  expect(app.asked.slice(before)).toHaveLength(4);
});

test("a retry after an LLM failure asks only for the sections of the failed call", async () => {
  let isDown = true;
  const app = setup(() => false, {
    isDown: (sections) => isDown && sections.includes(nameOf(0)),
  });
  // Each verdict of the second batch is a rejection, so its sections are also incomplete.
  const { complete } = app.client;
  app.client.complete = async (request) =>
    isDown && isVerifierRequest(request)
      ? { text: '{"supported": []}', promptTokens: 1, completionTokens: 1 }
      : complete(request);
  await app.register(8);
  isDown = false;
  app.asked.length = 0;
  await app.run(1);
  expect(app.asked).toEqual([0, 1, 2, 3].map(nameOf));
  expect(app.sectionsWithTwo()).toBe(4);
});

test("a section whose call always fails does not stop the daily try of the others", async () => {
  const app = setup((section) => section === nameOf(5), {
    isDown: (sections) => sections.includes(nameOf(0)),
  });
  await app.register(8);
  await app.run(60);
  const triesOf = () => app.asked.filter((section) => section === nameOf(5)).length;
  expect(triesOf()).toBe(1);
  await app.run(30 * 60); // The jobs of the failed sections run every 7 hours.
  expect(triesOf()).toBe(2);
});
