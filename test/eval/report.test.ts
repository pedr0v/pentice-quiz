import { describe, expect, test } from "vitest";
import {
  evaluateModel,
  formatRange,
  formatReports,
  gateFailures,
  summarizeRuns,
  worstRun,
} from "../../eval/report.ts";
import { ANNEX_BUILDINGS, annexMarkdown, badSet, contextTraps, pairs } from "../../eval/sets.ts";
import { pairAccuracy } from "../../eval/verifier-experiment.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import {
  fakeClient,
  HANG,
  honestClient,
  honestVerdict,
  isAbout,
  isVerifierRequest,
  lastMessage,
} from "../support/fake-llm.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const undetected = [...badSet, ...contextTraps]
  .filter(({ gate }) => gate === "verifier")
  .map(({ candidate }) => candidate as Candidate);
const paired = pairs.map(({ candidate }) => candidate as Candidate);
const badPrompts = undetected.map(({ prompt }) => prompt);

const evaluate = (client: ReturnType<typeof fakeClient>, repeat = 1) =>
  evaluateModel({ client, model: "fake-model", timeoutMs: 20, verifierTimeoutMs: 30, repeat });

const valuesOf = ({ evaluations }: { evaluations: { name: string; value: number }[] }) =>
  Object.fromEntries(evaluations.map(({ name, value }) => [name, value]));

const rejectEverything = () =>
  fakeClient((request) => (isVerifierRequest(request) ? '{"supported": []}' : "no JSON"));

test("a perfect model has a catch rate of 100% and no false rejection", async () => {
  const honest = honestClient([
    ...seeds,
    // The generator does not write the paired questions.
    ...paired.map((candidate) => ({ ...candidate, section: "none" })),
    // An honest verifier finds no support for a bad case.
    ...undetected.map((candidate) => ({ ...candidate, correct: [], section: "none" })),
  ]);
  const report = await evaluate(honest);

  expect(report.deterministicLayer).toEqual({ badCases: 32, undetected: 12 });
  expect(valuesOf(report.generator)).toEqual({
    valid_json_rate: 1,
    section_coverage: 1,
    multiple_answer_share: expect.any(Number),
  });
  expect(report.generator).toMatchObject({ candidates: 39, accepted: 39, errors: [] });
  expect(report.verifier.runs).toHaveLength(1);
  expect(valuesOf(report.verifier.runs[0]!)).toEqual({
    catch_rate: 1,
    false_rejection_rate: 0,
    mean_latency_ms: expect.any(Number),
    mean_tokens: 120,
    pair_accuracy: 1,
    pairs_without_verdict: 0,
    unanswered_rate: 0,
  });
  expect(report.verifier.runs[0]!.wrongVerdicts).toEqual([]);
  // 6 section batches, 12 hard cases, 12 paired questions and 39 seed questions
  expect(honest.requests).toHaveLength(69);
});

test("a wrong verdict is in the report with the ID of its case", async () => {
  const report = await evaluate(
    fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      const isBad = badPrompts.some((prompt) => lastMessage(request).includes(prompt));
      return isBad ? '{"supported": [0, 1, 2]}' : '{"supported": []}';
    }),
  );
  const [run] = report.verifier.runs;
  expect(valuesOf(run!)).toMatchObject({ catch_rate: 1, false_rejection_rate: 1 });
  expect(run!.wrongVerdicts).toHaveLength(51);
  expect(run!.wrongVerdicts[0]).toMatchObject({ id: pairs[0]!.id, origin: "synthetic" });
  expect(run!.wrongVerdicts[12]).toEqual({
    id: "harbor-lofts: What time does check-in open?",
    origin: "seed",
    status: "disagrees",
    reason: "The section supports no option",
  });
});

test("a model without an answer has no rates, not a perfect catch rate", async () => {
  const report = await evaluate(fakeClient(() => new Error("429 rate limit")));
  expect(report.generator.evaluations.map(({ name }) => name)).toEqual(["section_coverage"]);
  expect(report.generator.errors).toHaveLength(6);
  expect(report.verifier.runs[0]!.evaluations).toEqual([
    { name: "pairs_without_verdict", value: 1, comment: "12/12" },
    { name: "unanswered_rate", value: 1, comment: "63/63" },
  ]);
  expect(formatReports([report])).toContain("| Verifier: catch rate | no data |");
});

test("the two experiments use the two timeouts", async () => {
  const report = await evaluate(fakeClient(() => HANG));
  expect(report.generator.errors[0]).toContain("Timeout after 20 ms");
  expect(report.verifier.runs[0]!.wrongVerdicts[0]!.reason).toContain("Timeout after 30 ms");
}, 10_000);

test("the table has one column per model", async () => {
  const report = await evaluate(rejectEverything());
  const table = formatReports([report, { ...report, model: "other-model" }]).split("\n");
  expect(table[0]).toBe("| Measure | fake-model | other-model |");
  expect(table[1]).toBe("|---|---|---|");
  expect(table).toContain("| Generator: valid JSON | 0% (0/12) | 0% (0/12) |");
  expect(table).toContain("| Bad cases that gates 1 to 3 do not detect | 12/32 | 12/32 |");
  expect(table).toContain("| Verifier: catch rate | 100% (12/12) | 100% (12/12) |");
  expect(table).toContain("| Verifier: false rejection rate | 100% (51/51) | 100% (51/51) |");
});

/** Misses `missedInRun[n]` of the 12 bad cases in run n. It agrees with no good case. */
function unstableClient(missedInRun: number[]) {
  let requests = 0;
  return fakeClient((request) => {
    if (!isVerifierRequest(request)) return "no JSON";
    const run = Math.floor(requests++ / 63);
    const position = undetected.findIndex((candidate) => isAbout(request, candidate));
    const isMissed = position !== -1 && position < missedInRun[run]!;
    return isMissed ? honestVerdict(request, undetected) : '{"supported": []}';
  });
}

describe("repeated verifier runs", () => {
  test("the report has the range, each run and the cases with different verdicts", async () => {
    const client = unstableClient([0, 3, 0]);
    const report = await evaluate(client, 3);

    // The generator runs one time: 6 batches, and one repair request for each.
    expect(client.requests).toHaveLength(12 + 3 * 63);
    expect(report.verifier.runs.map((run) => valuesOf(run).catch_rate)).toEqual([1, 0.75, 1]);
    expect(report.verifier.ranges.find(({ name }) => name === "catch_rate")).toMatchObject({
      mean: expect.closeTo(0.9167, 3),
      min: 0.75,
      max: 1,
    });
    expect(report).toMatchObject({ partial: null, verifier: { unfinishedRun: null } });
    expect(report.verifier.casesWithOutage).toEqual([]);
    expect(report.verifier.changedVerdicts).toHaveLength(3);
    expect(report.verifier.changedVerdicts[0]).toEqual({
      id: expect.any(String),
      expected: "disagrees",
      verdicts: ["disagrees", "agrees", "disagrees"],
    });
    const table = formatReports([report]);
    expect(table).toContain("| Verifier: catch rate | 92% (75% to 100%, 3 runs) |");
    expect(table).toContain("| Verifier: cases with a changed verdict | 3 |");
    expect(table).toContain("| Verifier: cases with an outage | 0 |");
  });

  test("an outage is not a changed verdict", async () => {
    let requests = 0;
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ < 5 ? new Error("503") : '{"supported": []}';
    });
    const report = await evaluate(client, 2);
    expect(report.verifier.changedVerdicts).toEqual([]);
    expect(report.verifier.casesWithOutage).toHaveLength(5);
    expect(report.verifier.casesWithOutage[0]!.verdicts).toEqual(["unavailable", "disagrees"]);
    const table = formatReports([report]);
    expect(table).toContain("| Verifier: cases with a changed verdict | 0 |");
    expect(table).toContain("| Verifier: cases with an outage | 5 |");
  });

  test("one run gives the value with its counts", () => {
    const [range] = summarizeRuns([[{ name: "catch_rate", value: 0.75, comment: "9/12" }]]);
    expect(range).toMatchObject({ mean: 0.75, min: 0.75, max: 0.75 });
    expect(formatRange(range!, 1)).toBe("75% (9/12)");
  });

  test("a run without data does not count in the range", () => {
    const catchRate = (value: number) => [{ name: "catch_rate", value, comment: "" }];
    const [range] = summarizeRuns([catchRate(0.5), [], catchRate(1)]);
    expect(formatRange(range!, 3)).toBe("75% (50% to 100%, data in 2 of 3 runs)");
    const [one] = summarizeRuns([[], catchRate(0.5), []]);
    expect(formatRange(one!, 3)).toBe("50% (50% to 50%, data in 1 of 3 runs)");
  });
});

describe("the confusion matrix of a verifier run", () => {
  test("shows a case without an answer in the row of its class", async () => {
    let requests = 0;
    // The first 3 wrong questions have no answer, and the verifier accepts the next 2.
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      const position = requests++;
      if (position < 3) return new Error("503");
      if (position < 5) return honestVerdict(request, undetected);
      return position === 12 ? new Error("503") : '{"supported": []}';
    });
    const report = await evaluate(client);
    const [run] = report.verifier.runs;
    expect(run!.matrix).toEqual({
      wrong: { accepted: 2, rejected: 7, "no answer": 3 },
      good: { accepted: 0, rejected: 50, "no answer": 1 },
    });
    // The rate skips the 3 cases without an answer.
    expect(run!.evaluations).toContainEqual({ name: "catch_rate", value: 7 / 9, comment: "7/9" });
    const table = formatReports([report]);
    expect(table).toContain(
      "| Verifier: wrong questions, worst run | 2 accepted, 7 rejected, 3 no answer |",
    );
    expect(table).toContain("| fake-model, run 1 (worst): wrong | 2 | 7 | 3 |");
    expect(table).toContain("| fake-model, run 1 (worst): good | 0 | 50 | 1 |");
  });

  test("the lowest catch rate marks the worst run, then the highest false rejection rate", () => {
    const run = (catchRate: number | null, falseRejection: number, unanswered = 0) => ({
      evaluations: [
        ...(catchRate === null ? [] : [{ name: "catch_rate", value: catchRate }]),
        { name: "false_rejection_rate", value: falseRejection },
        { name: "unanswered_rate", value: unanswered },
      ],
    });
    expect(worstRun([run(1, 0.5), run(0.8, 0), run(0.9, 0.9)])).toBe(2);
    expect(worstRun([run(0.8, 0.1), run(0.8, 0.2), run(0.9, 1)])).toBe(2);
    expect(worstRun([run(0.8, 0.1), run(0.8, 0.1), run(0.8, 0.1, 0.3)])).toBe(3);
    expect(worstRun([run(0, 1), run(null, 0)])).toBe(2);
    expect(worstRun([])).toBeNull();
  });
});

describe("the pairs", () => {
  const result = (id: string, status: "agrees" | "disagrees" | "unavailable", pairOf?: string) => ({
    item: { input: { id, ...(pairOf === undefined ? {} : { pairOf }) } },
    output: { status },
  });

  test("the accuracy counts only the pairs with two verdicts", async () => {
    const itemResults = [
      result("one", "disagrees"),
      result("two", "agrees"),
      result("three", "disagrees"),
      result("four", "unavailable"),
      result("five", "disagrees"),
      result("one-pair", "agrees", "one"), // correct
      result("two-pair", "agrees", "two"), // the wrong question is accepted
      result("three-pair", "disagrees", "three"), // the good question is rejected
      result("four-pair", "agrees", "four"), // a missing verdict
      result("five-pair", "unavailable", "five"), // a missing verdict
      result("seed", "disagrees"), // not part of a pair
    ];
    expect(await pairAccuracy({ itemResults })).toEqual([
      { name: "pair_accuracy", value: 1 / 3, comment: "1/3" },
      { name: "pairs_without_verdict", value: 2 / 5, comment: "2/5" },
    ]);
  });

  test("a model that rejects each question has a perfect catch rate and no correct pair", async () => {
    const table = formatReports([await evaluate(rejectEverything())]);
    expect(table).toContain("| Verifier: catch rate | 100% (12/12) |");
    expect(table).toContain("| Verifier: pairs with two correct verdicts | 0% (0/12) |");
    expect(table).toContain("| Verifier: pairs without two verdicts | 0% (0/12) |");
  });
});

describe("a stop on the rate limit", () => {
  const limitedAfter = (answers: number) => {
    let requests = 0;
    return fakeClient((request) => {
      if (requests++ >= answers) return new RateLimitedError("Daily limit", 0);
      return isVerifierRequest(request)
        ? '{"supported": []}'
        : JSON.stringify({ questions: seeds });
    });
  };

  test("in the second verifier run keeps the first one", async () => {
    const report = await evaluate(limitedAfter(6 + 63 + 10), 3);
    expect(report.partial).toBe("The verifier experiment stopped in run 2 of 3, at item 13 of 63.");
    expect(report.verifier.runs).toHaveLength(1);
    expect(report.verifier.unfinishedRun).toMatchObject({ items: 13 });
    const table = formatReports([report]);
    expect(table).toContain("| Measure | fake-model (PARTIAL) |");
    expect(table).toContain("| Verifier: catch rate | 100% (12/12) |");
    expect(table).toContain(`PARTIAL: fake-model. ${report.partial}`);
  });

  test("in the generator experiment does not start the verifier", async () => {
    const client = limitedAfter(2);
    const report = await evaluate(client, 3);
    expect(report.partial).toBe(
      "The generator experiment stopped at item 5 of 6. The verifier experiment did not run.",
    );
    expect(client.requests).toHaveLength(2 + 3 * 2);
    expect(report.verifier).toMatchObject({ runs: [], ranges: [], unfinishedRun: null });
    expect(formatReports([report])).toContain("| Verifier: catch rate | no data |");
  });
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

  test("the worst run decides, not the mean", async () => {
    const report = await evaluate(unstableClient([0, 3, 0]), 3);
    expect(gateFailures(report, limits)).toEqual(["fake-model: catch_rate is 0.75, minimum 0.9"]);
    expect(gateFailures(report, { ...limits, minCatchRate: 0.75 })).toEqual([]);
  });

  test("the maximum of the other rates decides", async () => {
    let requests = 0;
    // The first run has no answer for 7 of the 63 cases.
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ < 7 ? new Error("503") : '{"supported": []}';
    });
    const report = await evaluate(client, 3);
    expect(gateFailures(report, { ...limits, maxFalseRejection: 0.9 })).toEqual([
      "fake-model: false_rejection_rate is 1, maximum 0.9",
      expect.stringMatching(/^fake-model: unanswered_rate is 0\.11\d+, maximum 0\.1$/),
    ]);
  });

  test("a rate that one run does not have does not pass", async () => {
    let requests = 0;
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ < 12 ? new Error("503") : '{"supported": []}';
    });
    const report = await evaluate(client, 2);
    expect(gateFailures(report, { ...limits, maxUnansweredRate: 1 })).toEqual([
      "fake-model: catch_rate is unknown, minimum 0.9",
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
