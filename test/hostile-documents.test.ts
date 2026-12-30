import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { saveHouseRules } from "../src/db/buildings.ts";
import { queryAll } from "../src/db/database.ts";
import { addQuestion } from "../src/db/questions.ts";
import type { Candidate } from "../src/domain/candidate.ts";
import { parseHouseRules } from "../src/domain/house-rules.ts";
import { toQuestion } from "../src/domain/question.ts";
import { createDuplicateGate } from "../src/domain/gates.ts";
import { findLimitProblem } from "../src/domain/passages.ts";
import { prepareQuestionBank } from "../src/generation/carry-over.ts";
import { generateBatch } from "../src/generation/generate.ts";
import { runNextJob } from "../src/jobs/worker.ts";
import {
  fakeClient,
  honestClient,
  honestVerdict,
  llmWith,
  isVerifierRequest,
  REJECT_ALL,
} from "./support/fake-llm.ts";
import { startSource } from "./support/source-server.ts";
import { testApp } from "./support/test-app.ts";
import { cpuMs } from "./support/cpu-time.ts";

/*
 * The house rules come from a URL that the app does not control. Each test here starts from a
 * document that stopped the process, or blocked it, in a security review.
 */

/** Runs a task and returns the longest work in which the process answered nothing else, in CPU ms. */
async function longestBlock(task: () => Promise<unknown>): Promise<number> {
  let last = cpuMs();
  let longest = 0;
  const beat = () => {
    longest = Math.max(longest, cpuMs() - last);
    last = cpuMs();
  };
  const timer = setInterval(beat, 5);
  try {
    await task();
  } finally {
    clearInterval(timer);
  }
  beat();
  return longest;
}

describe("a new version without the sections of the old questions", () => {
  /** Stores the versions directly, because the document limits reject most of these texts. */
  function changedDocument(row: { questions: number; sections: number; quoteLength: number }) {
    const app = testApp();
    const { db, now } = app.deps;
    const store = (markdown: string) => {
      const rules = parseHouseRules(markdown)!;
      const { building } = saveHouseRules(db, {
        sourceUrl: "https://example.com/rules.md",
        markdown,
        rules,
        now: now(),
      });
      return { building, section: rules.sections[0]! };
    };
    const quote = `guests must be quiet at night ${"and nice ".repeat(row.quoteLength / 9)}`.trim();
    const { building, section } = store(`# Oak House\n## Rules\n${quote}`);
    for (let index = 0; index < row.questions; index++) {
      const candidate: Candidate = {
        section: "Rules",
        prompt: `What is rule ${index}?`,
        options: [`right ${index}`, "wrong x", "wrong y", "wrong z"],
        correct: [0],
        quotes: [quote],
      };
      const origin = {
        buildingId: building.id,
        documentId: building.currentDocumentId,
        runId: null,
        source: "llm",
        strategy: "by_section",
        now: now(),
      } as const;
      addQuestion(db, { question: toQuestion(candidate, section, Math.random), section }, origin);
    }
    const names = Array.from({ length: row.sections }, (_, index) => index.toString(36));
    const next = store(`# Oak House\n${names.map((name) => `# ${name}\nb\n`).join("")}`);
    prepareQuestionBank(app.deps, next.building);
    return app;
  }

  // The first row blocked the process for 12 s, and the second one for 83 s.
  test.each([
    { questions: 12, sections: 300, quoteLength: 190_000, limit: 500 },
    { questions: 12, sections: 2000, quoteLength: 190_000, limit: 500 },
    { questions: 12, sections: 34_000, quoteLength: 190_000, limit: 1000 },
    { questions: 200, sections: 100, quoteLength: 2000, limit: 500 }, // The document limits accept it.
  ])(
    "$questions questions, $sections sections and a quote of $quoteLength characters block less than $limit ms",
    async (row) => {
      const app = changedDocument(row);
      const events: string[] = [];
      const block = await longestBlock(async () => {
        const job = runNextJob(app.deps).then(() => events.push("job"));
        const health = await app.call("GET", "/healthz");
        events.push(`health ${health.status}`);
        await job;
      });
      expect(block).toBeLessThan(row.limit);
      // The job is not complete when the health request gets its answer.
      expect(events).toEqual(["health 200", "job"]);
      expect(
        queryAll(app.deps.db, "SELECT DISTINCT retired_reason AS reason FROM questions"),
      ).toEqual([{ reason: "rule_changed" }]);
    },
  );
});

test("a list of 5 KB with rules of 9 MB needs less than 1 s and 256 MB", () => {
  const script = join(import.meta.dirname, "support/expanding-list.ts");
  const child = spawnSync(process.execPath, ["--max-old-space-size=256", script], {
    encoding: "utf8",
    timeout: 60_000, // Stops only a script that hangs.
  });
  expect(child.status).toBe(0);
  const { milliseconds, megabytes, ...result } = JSON.parse(child.stdout);
  const reasons = ["The quote refers to more than 4000 characters of rules: "];
  expect(result).toEqual({
    review: { problem: 'The section "Rules" has a rule with more than 2000 characters.', reasons },
    atLimit: { problem: null, reasons },
  });
  expect(milliseconds).toBeLessThan(1000);
  expect(megabytes).toBeLessThan(256);
});

test("500 guests who miss 6 long rules give small pages, and a guest does not wait", async () => {
  // Each quote gives one rule of almost 2000 characters, the longest that a document can have.
  const rule = (index: number) => `Rule ${index} is ${"very ".repeat(396)}long`;
  const questions = Array.from({ length: 12 }, (_, index) => ({
    section: "Rules",
    prompt: `What does rule ${index} say?`,
    options: [`${index} is right`, "wrong x", "wrong y", "wrong z"],
    correct: [0],
    quotes: [`Rule ${index} is very`],
  }));
  const client = fakeClient((request) =>
    isVerifierRequest(request) ? honestVerdict(request, questions) : JSON.stringify({ questions }),
  );
  const app = testApp({ client });
  const source = await startSource(
    `# Oak House\n## Rules\n${questions.map((_, index) => `- ${rule(index)}\n`).join("")}`,
  );
  await app.register(source.url);
  let token = "";
  for (let index = 0; index < 500; index++) {
    token = await app.invite("oak-house", `GUEST-${index}`);
    await app.completeQuiz(token, [0, 1, 2, 3, 4, 5]);
  }

  const path = "/api/buildings/oak-house/attempts";
  const guests = new Set<string>();
  let cursor: string | null = null;
  do {
    const start = cpuMs();
    const query: string = cursor === null ? "limit=100" : `limit=100&cursor=${cursor}`;
    const { body } = await app.ops("GET", `${path}?${query}`);
    expect(cpuMs() - start).toBeLessThan(200);
    expect(JSON.stringify(body).length).toBeLessThan(150_000);
    for (const { guestRef, missedRules } of body.guests) {
      expect(missedRules).toHaveLength(6);
      guests.add(guestRef);
    }
    cursor = body.nextCursor;
  } while (cursor !== null);
  expect(guests.size).toBe(500);

  const start = cpuMs();
  const { body } = await app.call("GET", "/api/invite", token);
  expect(cpuMs() - start).toBeLessThan(100);
  expect(body.oftenMissed).toEqual(["Rules"]);
});

test("a document of 100 sections needs 3 runs of 100 LLM calls or fewer", async () => {
  const sectionNames = Array.from({ length: 100 }, (_, index) => `Topic ${index}`);
  const questions: Candidate[] = sectionNames.flatMap((section) =>
    ["pets", "bikes"].map((thing) => ({
      section,
      prompt: `What does ${section} say about ${thing}?`,
      options: [`No ${thing}`, "wrong x", "wrong y", "wrong z"],
      correct: [0],
      quotes: [`${section} permits no ${thing}.`],
    })),
  );
  const client = honestClient(questions);
  const app = testApp({ client });
  const document = questions.map(({ quotes }) => quotes[0]!);
  const source = await startSource(
    `# Oak House\n${sectionNames.map((name, index) => `## ${name}\n${document.slice(2 * index, 2 * index + 2).join("\n\n")}\n`).join("")}`,
  );
  await app.ops("POST", "/api/buildings", { url: source.url });

  // The runs of the other building start before the second run of this one.
  const small = await startSource("# Elm House\n## Rules\nNo pets in the building.");
  await app.ops("POST", "/api/buildings", { url: small.url });

  const calls: number[] = [];
  for (let run = 0; run < 3; run++) {
    client.requests.length = 0;
    await runNextJob(app.deps);
    calls.push(client.requests.length);
    await app.runDueJobs();
    app.wait(3); // The queue waits 30 seconds, then 2 minutes.
  }
  // 25 calls to the generator and 200 to the verifier. A new run plans an incomplete batch again.
  expect(calls).toEqual([100, 100, 27]);
  expect(app.jobs("generate_questions")).toMatchObject([
    { payload: { documentId: 2 } },
    { status: "succeeded", attempts: 3, payload: { documentId: 1 } },
  ]);
  const runs = queryAll<{ status: string; error: string | null }>(
    app.deps.db,
    "SELECT status, error FROM generation_runs WHERE document_id = 1 ORDER BY id",
  );
  const error = "The run reached its limit of 100 LLM calls. The next run continues.";
  expect(runs).toEqual([
    { status: "failed", error },
    { status: "failed", error },
    { status: "completed", error: null },
  ]);
  const { body } = await app.ops("GET", "/api/buildings");
  const oak = body.buildings.find(({ slug }: { slug: string }) => slug === "oak-house");
  expect(oak.activeQuestions).toBe(200);
});

test("a model that writes 1000 questions gets 100 LLM calls in one run", async () => {
  const questions = Array.from({ length: 1000 }, (_, index) => ({
    section: "Rules",
    prompt: `What does this rule say about ${index.toString(36).replace(/\d/g, "-")}?`,
    options: ["No pets", "wrong x", "wrong y", "wrong z"],
    correct: [0],
    quotes: ["No pets in the building."],
  }));
  const client = fakeClient((request) =>
    isVerifierRequest(request) ? REJECT_ALL : JSON.stringify({ questions }),
  );
  const app = testApp({ client });
  const source = await startSource("# Oak House\n## Rules\nNo pets in the building.");
  await app.register(source.url);
  expect(client.requests).toHaveLength(100);
  expect(app.jobs("generate_questions")).toMatchObject([
    { status: "queued", lastError: "The bank has only 0 questions after the run" },
  ]);
});

test("200 rejected questions about a section of 200 KB block less than 200 ms", async () => {
  // The section is at the limits: almost 500 rules of almost 2000 normalized characters.
  const text = `${"\uFDFA".repeat(110)}\n\n`.repeat(490);
  const sections = [{ name: "Rules", order: 0, text }];
  expect(findLimitProblem({ title: "Oak House", sections })).toBeNull();
  const candidate = {
    section: "Rules",
    prompt: "What does the rule say?",
    options: ["No pets", "wrong x", "wrong y", "wrong z"],
    correct: [0],
    quotes: ["No pets in the building."],
  };
  const questions = Array.from({ length: 200 }, () => candidate);
  const block = await longestBlock(() =>
    generateBatch(llmWith(fakeClient(() => JSON.stringify({ questions }))), {
      sections,
      batch: { passages: [], questionsPerPassage: 2 },
      duplicates: createDuplicateGate([]),
      random: Math.random,
      maxCalls: 100,
    }),
  );
  expect(block).toBeLessThan(200);
});
