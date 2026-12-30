import { expect, test } from "vitest";
import { execute, queryAll } from "../../src/db/database.ts";
import { enqueue } from "../../src/jobs/queue.ts";
import {
  fakeClient,
  isVerifierRequest,
  lastMessage,
  REJECT_ALL,
  verdictOf,
} from "../support/fake-llm.ts";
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
      if (isRejected(section!)) return REJECT_ALL;
      return verdictOf([options.indexOf(color)], [`The ${section} ${thing} is ${color}.`]);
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
  const register = async (count: number) => {
    const source = await startSource(markdownOf(count));
    const { body } = await app.register(source.url);
    return { source, slug: body.slug as string };
  };
  /** Retires the first question that the current version has in this section. */
  const retireOne = async (section: string) => {
    app.wait(1);
    const [question] = queryAll<{ id: number }>(
      app.deps.db,
      `SELECT q.id FROM document_questions l JOIN questions q ON q.id = l.question_id
       WHERE l.section = 'Room ${section}' AND q.retired_at IS NULL ORDER BY l.document_id DESC`,
    );
    await app.ops("POST", `/api/questions/${question!.id}/retire`, { reason: "Unclear rule" });
  };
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
  return { ...app, client, asked, register, retireOne, run, sectionsWithTwo };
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

test("a retirement between two runs resets only the section of its question", async () => {
  const rejected = new Set(Array.from({ length: 43 }, (_, index) => nameOf(index)));
  const app = setup((section) => rejected.has(section));
  await app.register(100);
  await app.retireOne(nameOf(43));
  const before = app.asked.length;
  await app.run(20);
  expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded", attempts: 3 }]);
  // The section of the question gets one more try. Without a retirement, the job needs 227 calls.
  expect(app.asked.slice(before).filter((name) => name === nameOf(43))).toHaveLength(1);
  expect(app.client.requests).toHaveLength(228);
  expect(new Set(app.asked).size).toBe(100);
  for (const name of rejected) {
    expect(app.asked.filter((asked) => asked === name).length).toBeLessThanOrEqual(2);
  }
});

test("a retirement after the job asks only for the section of its question", async () => {
  const app = setup((section) => section === nameOf(0));
  const { slug } = await app.register(8);
  await app.retireOne(nameOf(5));
  app.asked.length = 0;
  await app.ops("POST", `/api/buildings/${slug}/refresh`);
  await app.run(5);
  expect(app.asked).toEqual([nameOf(5)]);
});

test("a retirement resets the section that has the question in the current version", async () => {
  const app = setup((section) => section === nameOf(0));
  const { source, slug } = await app.register(8);
  // The rule moves to a section with another heading, so the first heading of its question is old.
  source.markdown = source.markdown.replace(`## Room ${nameOf(5)}`, "## Room new");
  await app.ops("POST", `/api/buildings/${slug}/refresh`);
  await app.run(5);
  // After the first retirement, the section has a try. The second one must reset it.
  for (let retired = 0; retired < 2; retired++) {
    await app.retireOne("new");
    app.asked.length = 0;
    await app.ops("POST", `/api/buildings/${slug}/refresh`);
    await app.run(5);
    expect(app.asked).toEqual(["new"]);
  }
});

test("the tries of another building with the same section names do not count", async () => {
  const app = setup((section) => section === nameOf(0));
  await app.register(4);
  app.asked.length = 0;
  // The models got the first 4 sections before, but not for this building.
  await app.register(8);
  expect(app.asked).toEqual(Array.from({ length: 8 }, (_, index) => nameOf(index)));
});

test("the tries of another strategy do not count", async () => {
  const names = [0, 1].map(nameOf);
  const app = setup((section) => names.includes(section));
  const { source } = await app.register(8);
  // Only the first section has a rule with a risk.
  source.markdown = source.markdown.replace("door is red.", "door is red. You must not open it.");
  await app.run(61);
  app.wait(25 * 60);
  app.asked.length = 0;
  const payload = { documentId: 2, strategy: "by_risk" } as const;
  enqueue(app.deps.db, app.deps.now(), { kind: "generate_questions", payload, dedupeKey: "risk" });
  await app.runDueJobs();
  expect(app.asked).toEqual([names[0], ...names]);
});

test("a retake with a high target continues after a run that stopped", async () => {
  const app = setup((section) => section === nameOf(0));
  const count = 60;
  await app.register(count);
  await app.run(10);
  expect(app.jobs("generate_questions")).toMatchObject([{ status: "succeeded" }]);
  app.asked.length = 0;
  // The model repeats its questions, so the 15 batches need 17 calls. The second run continues.
  app.deps.config.maxLlmCallsPerRun = 10;
  enqueue(app.deps.db, app.deps.now(), {
    kind: "generate_questions",
    payload: { documentId: 1, strategy: "by_section", questionsPerSection: 4 },
    dedupeKey: "retake",
  });
  await app.runDueJobs();
  await app.run(20);
  expect(app.jobs("generate_questions")[0]).toMatchObject({ status: "succeeded", attempts: 2 });
  // The stop repeats the 4 sections of one batch.
  expect(app.asked).toHaveLength(count + 4);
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
      ? { text: REJECT_ALL, promptTokens: 1, completionTokens: 1 }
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
