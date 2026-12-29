import { describe, expect, test } from "vitest";
import type { Candidate } from "../../src/domain/candidate.ts";
import { honestClient, llmWith } from "../support/fake-llm.ts";
import { testApp } from "../support/test-app.ts";

const bags: Candidate = {
  section: "Trash and recycling",
  prompt: "Where must a guest not leave bags?",
  options: ["In the hallway", "In the chute", "In the blue bins", "On level B1"],
  correct: [0],
  quotes: ["Do not leave bags in the hallway"],
};

/** A building with exactly 5 active questions and no job in the queue. */
async function setup() {
  const app = testApp();
  const { slug } = await app.registerAnnex("harbor-lofts");
  const active = async (): Promise<{ id: number }[]> => {
    const { body } = await app.ops("GET", `/api/buildings/${slug}/questions`);
    return body.questions.filter((item: { retiredAt: string | null }) => item.retiredAt === null);
  };
  const retireOne = async () => {
    const [question] = await active();
    await app.ops("POST", `/api/questions/${question!.id}/retire`, { reason: "Unclear" });
  };
  while ((await active()).length > 5) await retireOne();
  app.wait(1);
  const startQuiz = async () => app.call("POST", "/api/attempts", await app.invite(slug));
  return { ...app, retireOne, startQuiz };
}

describe("a bank with fewer than 5 questions", () => {
  test("a retirement queues a generation immediately", async () => {
    const { retireOne, jobs, deps, startQuiz, runDueJobs } = await setup();
    const before = jobs("generate_questions").length;
    // A retired fact stays blocked, so the model writes a question on another fact.
    deps.llm = llmWith(honestClient([bags]));
    await retireOne();
    expect(jobs("generate_questions")).toHaveLength(before + 1);
    expect(jobs("generate_questions")[0]).toMatchObject({ status: "queued" });
    expect((await startQuiz()).status).toBe(503);
    await runDueJobs();
    expect((await startQuiz()).status).toBe(201);
  });

  test("an attempt request queues a generation if no job is pending", async () => {
    const { retireOne, jobs, deps, startQuiz } = await setup();
    await retireOne();
    deps.db.exec("DELETE FROM jobs WHERE kind = 'generate_questions'");
    expect(await startQuiz()).toMatchObject({
      status: 503,
      body: { error: { code: "quiz_not_ready" } },
    });
    expect(jobs("generate_questions")).toMatchObject([{ status: "queued" }]);
  });

  test("without an API key, the requests of the guests do not queue a job each time", async () => {
    const { retireOne, jobs, startQuiz, runDueJobs } = await setup();
    await retireOne();
    await runDueJobs();
    const count = jobs("generate_questions").length;
    for (let request = 0; request < 3; request++) {
      await startQuiz();
      await runDueJobs();
    }
    expect(jobs("generate_questions")).toHaveLength(count);
  });
});

test("a retirement queues nothing if 5 questions or more stay", async () => {
  const { jobs } = await setup();
  expect(jobs("generate_questions")).toHaveLength(1);
});
