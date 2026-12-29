import { describe, expect, test } from "vitest";
import { evaluateModel, formatReports, gateFailures } from "../../eval/report.ts";
import { ANNEX_BUILDINGS, annexMarkdown, badSet, contextTraps } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { fakeClient, honestClient, isVerifierRequest, lastMessage } from "../support/fake-llm.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const badPrompts = [...badSet, ...contextTraps]
  .filter(({ gate }) => gate === "verifier")
  .map(({ candidate }) => (candidate as Candidate).prompt);

const evaluate = (client: ReturnType<typeof fakeClient>) =>
  evaluateModel({ client, model: "fake-model", timeoutMs: 20 });

const valuesOf = ({ evaluations }: { evaluations: { name: string; value: number }[] }) =>
  Object.fromEntries(evaluations.map(({ name, value }) => [name, value]));

const rejectEverything = () =>
  fakeClient((request) => (isVerifierRequest(request) ? '{"supported": []}' : "no JSON"));

test("a perfect model has a catch rate of 100% and no false rejection", async () => {
  const honest = honestClient([
    ...seeds,
    // An honest verifier finds no support for a bad case.
    ...[...badSet, ...contextTraps]
      .filter(({ gate }) => gate === "verifier")
      .map(({ candidate }) => ({ ...(candidate as Candidate), correct: [], section: "none" })),
  ]);
  const report = await evaluate(honest);

  expect(report.deterministicLayer).toEqual({ badCases: 32, undetected: 12 });
  expect(valuesOf(report.generator)).toEqual({
    valid_json_rate: 1,
    section_coverage: 1,
    multiple_answer_share: expect.any(Number),
  });
  expect(report.generator).toMatchObject({ candidates: 39, accepted: 39, errors: [] });
  expect(valuesOf(report.verifier)).toEqual({
    catch_rate: 1,
    false_rejection_rate: 0,
    mean_latency_ms: expect.any(Number),
    mean_tokens: 120,
    unanswered_rate: 0,
  });
  expect(report.verifier.wrongVerdicts).toEqual([]);
  // 6 section batches, 12 bad cases and 39 good cases
  expect(honest.requests).toHaveLength(57);
});

test("a wrong verdict is in the report with the ID of its case", async () => {
  const report = await evaluate(
    fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      const isBad = badPrompts.some((prompt) => lastMessage(request).includes(prompt));
      return isBad ? '{"supported": [0, 1, 2]}' : '{"supported": []}';
    }),
  );
  expect(valuesOf(report.verifier)).toMatchObject({ catch_rate: 1, false_rejection_rate: 1 });
  expect(report.verifier.wrongVerdicts).toHaveLength(39);
  expect(report.verifier.wrongVerdicts[0]).toEqual({
    id: "harbor-lofts: What time does check-in open?",
    status: "disagrees",
    reason: "The section supports no option",
  });
});

test("a model without an answer has no rates, not a perfect catch rate", async () => {
  const report = await evaluate(fakeClient(() => new Error("429 rate limit")));
  expect(report.generator.evaluations.map(({ name }) => name)).toEqual(["section_coverage"]);
  expect(report.generator.errors).toHaveLength(6);
  expect(report.verifier.evaluations).toEqual([
    { name: "unanswered_rate", value: 1, comment: "51/51" },
  ]);
  expect(formatReports([report])).toContain("| Verifier: catch rate | no data |");
});

test("the table has one column per model", async () => {
  const report = await evaluate(rejectEverything());
  const table = formatReports([report, { ...report, model: "other-model" }]).split("\n");
  expect(table[0]).toBe("| Measure | fake-model | other-model |");
  expect(table[1]).toBe("|---|---|---|");
  expect(table).toContain("| Generator: valid JSON | 0% (0/12) | 0% (0/12) |");
  expect(table).toContain("| Bad cases that gates 1 to 3 do not detect | 12/32 | 12/32 |");
  expect(table).toContain("| Verifier: catch rate | 100% (12/12) | 100% (12/12) |");
  expect(table).toContain("| Verifier: false rejection rate | 100% (39/39) | 100% (39/39) |");
});

describe("the gate", () => {
  const limits = { minCatchRate: 0.9, maxFalseRejection: 1, maxUnansweredRate: 0.1 };

  test("a model that answers only some cases does not pass", async () => {
    const report = await evaluate(
      fakeClient((request) => {
        const isAnswered = lastMessage(request).includes(badPrompts[0]!);
        return isAnswered || lastMessage(request).includes("What time does check-in open?")
          ? '{"supported": []}'
          : new Error("503");
      }),
    );
    // The rates of the answered cases are inside their limits.
    expect(gateFailures(report, limits)).toEqual([
      expect.stringMatching(/^fake-model: unanswered_rate is 0\.9\d+, maximum 0\.1$/),
    ]);
  });

  test("a rate without data does not pass", async () => {
    const report = await evaluate(fakeClient(() => new Error("503")));
    expect(gateFailures(report, { ...limits, maxUnansweredRate: 1 })).toEqual([
      "fake-model: catch_rate is unknown, minimum 0.9",
      "fake-model: false_rejection_rate is unknown, maximum 1",
    ]);
  });

  test("a model inside each limit passes", async () => {
    expect(gateFailures(await evaluate(rejectEverything()), limits)).toEqual([]);
    expect(
      gateFailures(await evaluate(rejectEverything()), { ...limits, maxFalseRejection: 0.5 }),
    ).toEqual(["fake-model: false_rejection_rate is 1, maximum 0.5"]);
  });
});
