import { expect, test } from "vitest";
import { evaluateModel, formatReports } from "../../eval/report.ts";
import { ANNEX_BUILDINGS, annexMarkdown, badSet, contextTraps } from "../../eval/sets.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { sha256 } from "../../src/domain/hash.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { fakeClient, honestClient, isVerifierRequest, lastMessage } from "../support/fake-llm.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(sha256(annexMarkdown(building))) as Candidate[],
);
const badPrompts = [...badSet, ...contextTraps]
  .filter(({ gate }) => gate === "verifier")
  .map(({ candidate }) => (candidate as Candidate).prompt);

const evaluate = (client: ReturnType<typeof fakeClient>) =>
  evaluateModel({ client, model: "fake-model", timeoutMs: 20, pauseMs: 0 });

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

  expect(report.deterministicLayer).toEqual({ badCases: 29, undetected: 9 });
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
    unanswered: 0,
  });
  expect(report.verifier.wrongVerdicts).toEqual([]);
  // 6 section batches, 9 bad cases and 39 good cases
  expect(honest.requests).toHaveLength(54);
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
    { name: "unanswered", value: 48, comment: "48/48" },
  ]);
  expect(formatReports([report])).toContain("| Verifier: catch rate | no data |");
});

test("the table has one column per model", async () => {
  const report = await evaluate(rejectEverything());
  const table = formatReports([report, { ...report, model: "other-model" }]).split("\n");
  expect(table[0]).toBe("| Measure | fake-model | other-model |");
  expect(table[1]).toBe("|---|---|---|");
  expect(table).toContain("| Generator: valid JSON | 0% (0/12) | 0% (0/12) |");
  expect(table).toContain("| Bad cases that gates 1 to 3 do not detect | 9/29 | 9/29 |");
  expect(table).toContain("| Verifier: catch rate | 100% (9/9) | 100% (9/9) |");
  expect(table).toContain("| Verifier: false rejection rate | 100% (39/39) | 100% (39/39) |");
});
