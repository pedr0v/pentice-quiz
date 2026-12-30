import { describe, expect, onTestFinished, test, vi } from "vitest";
import { gateFailures, gateWarnings } from "../../eval/gate.ts";
import { formatRange, formatReports } from "../../eval/model-table.ts";
import { type EvalInput, evaluateModel, summarizeRuns, worstRun } from "../../eval/report.ts";
import {
  ANNEX_BUILDINGS,
  annexMarkdown,
  badSet,
  contextTraps,
  ERROR_KINDS,
  pairs,
} from "../../eval/sets.ts";
import { hardCasesOf, pairAccuracy, verifierSets } from "../../eval/verifier-experiment.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import { readSeedCandidates } from "../../src/generation/seed-bank.ts";
import type { Verdict } from "../../src/generation/verify.ts";
import { RateLimitedError } from "../../src/llm/client.ts";
import {
  asksFor,
  fakeClient,
  HANG,
  honestClient,
  honestVerdict,
  isAbout,
  isVerifierRequest,
  REJECT_ALL,
} from "../support/fake-llm.ts";

const seeds = ANNEX_BUILDINGS.flatMap(
  (building) => readSeedCandidates(annexMarkdown(building)) as Candidate[],
);
const undetected = [...badSet, ...contextTraps]
  .filter(({ gate }) => gate === "verifier")
  .map(({ candidate }) => candidate as Candidate);
const paired = pairs.map(({ candidate }) => candidate as Candidate);
// The hard cases are the first cases of a verifier run.
const HARD = undetected.length;
const CASES = verifierSets.complete.length;

const measure = (client: EvalInput["client"], options: Partial<EvalInput> = {}) =>
  evaluateModel({
    client,
    model: "fake-model",
    timeoutMs: 20,
    verifierTimeoutMs: 30,
    repeat: 1,
    ...options,
  });

/** Runs both experiments, so the report has both parts. */
async function evaluate(client: EvalInput["client"], repeat = 1, cases = verifierSets.complete) {
  const { generator, verifier, ...rest } = await measure(client, { repeat, cases });
  return { ...rest, generator: generator!, verifier: verifier! };
}

const valuesOf = ({ evaluations }: { evaluations: { name: string; value: number }[] }) =>
  Object.fromEntries(evaluations.map(({ name, value }) => [name, value]));

const rejectEverything = () =>
  fakeClient((request) => (isVerifierRequest(request) ? REJECT_ALL : "no JSON"));

test("a perfect model has a catch rate of 100% and no false rejection", async () => {
  const honest = honestClient([
    ...seeds,
    // The generator does not write the paired questions.
    ...paired.map((candidate) => ({ ...candidate, section: "none" })),
    // An honest verifier finds no support for a bad case.
    ...undetected.map((candidate) => ({ ...candidate, correct: [], section: "none" })),
  ]);
  const report = await evaluate(honest);

  expect(report.verifier.deterministicLayer).toEqual({ badCases: 56, undetected: 34 });
  expect(valuesOf(report.generator)).toEqual({
    valid_json_rate: 1,
    usable_output_rate: 1,
    section_coverage: 1,
    multiple_answer_share: expect.any(Number),
    batches_without_output: 0,
    generator_mean_latency_ms: expect.any(Number),
    generator_max_latency_ms: expect.any(Number),
    generator_timeout_rate: 0,
  });
  expect(report.generator).toMatchObject({ candidates: 39, accepted: 39, errors: [] });
  expect(report.verifier.runs).toHaveLength(1);
  expect(valuesOf(report.verifier.runs[0]!)).toEqual({
    catch_rate: 1,
    false_rejection_rate: 0,
    verifier_mean_latency_ms: expect.any(Number),
    verifier_max_latency_ms: expect.any(Number),
    verifier_timeout_rate: 0,
    invalid_quote_rate: 0,
    no_valid_quote_rate: 0,
    unclear_decision_rate: 0,
    mean_tokens: 120,
    pair_accuracy: 1,
    pairs_without_verdict: 0,
    unanswered_rate: 0,
  });
  expect(report.verifier.runs[0]!.wrongVerdicts).toEqual([]);
  // 6 section batches, 34 hard cases, 35 paired questions and 36 seed questions
  expect(honest.requests).toHaveLength(6 + 34 + 35 + 36);
});

test("valid JSON without a usable question is valid JSON, and gate 1 rejects its questions", async () => {
  const threeOptions = seeds.map((seed) => ({ ...seed, options: seed.options.slice(0, 3) }));
  let requests = 0;
  // Batch 1: 10 wrong questions, then a repair with the 10 correct ones. Batch 2: no JSON two times.
  const client = fakeClient((request) => {
    const position = requests++;
    if (position === 2 || position === 3) return "no JSON";
    const isRepair = request.messages.length > 2;
    const questions = isRepair ? seeds : threeOptions;
    const [first] = request.messages.slice(1);
    return JSON.stringify({
      questions: questions.filter(({ section }) => first!.content.includes(` name="${section}">`)),
    });
  });
  const report = await measure(client, { only: "generator" });
  // 6 batches with 2 outputs each. The repaired batches give each question two times.
  const { candidates, accepted, rejectedByGate } = report.generator!;
  expect(rejectedByGate).toMatchObject({ schema: accepted, duplicate: 0 });
  expect(candidates).toBe(2 * accepted);
  expect(accepted).toBeGreaterThan(0);
  const table = formatReports([report]);
  expect(table).toContain("| Generator: valid JSON | 83% (10/12) |");
  expect(table).toContain("| Generator: outputs with a usable question | 42% (5/12) |");
});

test("an output that names only sections that do not exist is not usable", async () => {
  const client = fakeClient(() =>
    JSON.stringify({ questions: [{ ...seeds[0]!, section: "No such section" }] }),
  );
  const report = await measure(client, { only: "generator" });
  expect(report.generator!.rejectedByGate).toMatchObject({ schema: 6 });
  const table = formatReports([report]);
  expect(table).toContain("| Generator: valid JSON | 100% (6/6) |");
  expect(table).toContain("| Generator: outputs with a usable question | 0% (0/6) |");
});

test("the heading and a row name the batches without an output", async () => {
  let requests = 0;
  const client = fakeClient((request) =>
    requests++ === 2
      ? JSON.stringify({ questions: seeds.filter(({ section }) => asksFor(request, section)) })
      : HANG,
  );
  const table = formatReports([await measure(client, { only: "generator" })]);
  expect(table).toContain("| Measure | fake-model (NO OUTPUT for 5/6 batches) |");
  expect(table).toContain("| Generator: batches without an output | 83% (5/6) |");
  expect(table).toContain("| Generator: valid JSON | 100% (1/1) |");
  expect(table).not.toContain("PARTIAL");
});

test("the reports show the mean and the maximum latency", async () => {
  let time = 0;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  onTestFinished(() => void vi.restoreAllMocks());
  const latencies = [100, 300, 200, 5000, 100, 200];
  let requests = 0;
  const client = fakeClient((request) => {
    if (isVerifierRequest(request)) {
      time += requests++ === 10 ? 700 : 100;
      return REJECT_ALL;
    }
    const latency = latencies[requests++]!;
    time += latency;
    // A failed call has no latency that helps to set the timeout.
    return latency === 5000 ? new Error("503") : JSON.stringify({ questions: [seeds[0]] });
  });
  const table = formatReports([await evaluate(client, 1, verifierSets.pairs)]);
  expect(table).toContain("| Generator: mean latency of a call with an output | 180 ms |");
  expect(table).toContain("| Generator: maximum latency of a call with an output | 300 ms |");
  expect(table).toContain("| Verifier: mean latency of a call with an output | 109 ms |");
  expect(table).toContain("| Verifier: maximum latency of a call with an output | 700 ms |");
});

test("a call that reached the timeout is in a row of its own and not in the latency", async () => {
  let time = 0;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  onTestFinished(() => void vi.restoreAllMocks());
  let verifierCalls = 0;
  let generatorCalls = 0;
  const client = fakeClient((request) => {
    if (!isVerifierRequest(request)) {
      time += 200;
      return generatorCalls++ === 0 ? HANG : JSON.stringify({ questions: [seeds[0]] });
    }
    const position = verifierCalls++;
    time += position === 1 ? 50 : 100;
    // An HTTP error is no timeout. The third question needs a repair, and its two calls do not add up.
    if (position === 0) return HANG;
    if (position === 1) return new Error("503");
    return position === 2 ? "no JSON" : REJECT_ALL;
  });
  const table = formatReports([await evaluate(client, 1, verifierSets.pairs)]);
  expect(table).toContain("| Generator: calls that reached the timeout | 17% (1/6) |");
  expect(table).toContain("| Verifier: calls that reached the timeout | 1% (1/70) |");
  expect(table).toContain("| Verifier: mean latency of a call with an output | 100 ms |");
  expect(table).toContain("| Verifier: maximum latency of a call with an output | 100 ms |");
});

test("the questions of an output that no repair corrects are candidates too", async () => {
  const wrong = { ...seeds[0]!, options: ["one", "two", "three"] };
  const client = fakeClient(() => JSON.stringify({ questions: [wrong, wrong] }));
  const report = await measure(client, { only: "generator" });
  expect(report.generator).toMatchObject({
    candidates: 6 * 2 * 2,
    accepted: 0,
    rejectedByGate: { schema: 6 * 2 * 2 },
  });
  expect(report.generator!.errors).toHaveLength(6);
});

test("a wrong verdict is in the report with the ID of its case", async () => {
  const report = await evaluate(rejectEverything());
  const [run] = report.verifier.runs;
  expect(valuesOf(run!)).toMatchObject({ catch_rate: 1, false_rejection_rate: 1 });
  expect(run!.wrongVerdicts).toHaveLength(35 + 36);
  expect(run!.wrongVerdicts[0]).toMatchObject({ id: pairs[0]!.id, origin: "synthetic" });
  expect(run!.wrongVerdicts[35]).toEqual({
    id: "harbor-lofts: What time does check-in open?",
    origin: "seed",
    status: "disagrees",
    reason: 'The verifier says that "4:00 PM" is not correct: The section does not state it.',
  });
});

test("a model without an answer has no rates, not a perfect catch rate", async () => {
  const report = await evaluate(fakeClient(() => new Error("429 rate limit")));
  expect(report.generator.evaluations.map(({ name }) => name)).toEqual([
    "batches_without_output",
    "section_coverage",
    "generator_timeout_rate",
  ]);
  expect(report.generator.errors).toHaveLength(6);
  expect(report.verifier.runs[0]!.evaluations).toEqual([
    { name: "pairs_without_verdict", value: 1, comment: "33/33" },
    { name: "verifier_timeout_rate", value: 0, comment: "0/105" },
    { name: "unanswered_rate", value: 1, comment: "105/105" },
  ]);
  expect(formatReports([report])).toContain("| Verifier: catch rate | no data |");
});

test("the two experiments use the two timeouts", async () => {
  const report = await evaluate(fakeClient(() => HANG));
  expect(report.generator.errors[0]).toContain("Timeout after 20 ms");
  expect(report.verifier.runs[0]!.wrongVerdicts[0]!.reason).toContain("Timeout after 30 ms");
});

test("the table has one column per model", async () => {
  const report = await evaluate(rejectEverything());
  const table = formatReports([report, { ...report, model: "other-model" }]).split("\n");
  expect(table[0]).toBe("| Measure | fake-model | other-model |");
  expect(table[1]).toBe("|---|---|---|");
  expect(table).toContain("| Generator: valid JSON | 0% (0/12) | 0% (0/12) |");
  expect(table).toContain("| Bad cases that gates 1 to 3 do not detect | 34/56 | 34/56 |");
  expect(table).toContain("| Verifier: catch rate | 100% (34/34) | 100% (34/34) |");
  expect(table).toContain("| Verifier: false rejection rate | 100% (71/71) | 100% (71/71) |");
  // 34 / (34 + 1.96^2) = 90%, and 71 / (71 + 1.96^2) = 95%
  expect(table).toContain(
    "| Verifier: catch rate, 95% interval | 90% to 100% (34/34) | 90% to 100% (34/34) |",
  );
  expect(table).toContain(
    "| Verifier: false rejection rate, 95% interval | 95% to 100% (71/71) | 95% to 100% (71/71) |",
  );
});

/** Misses `missedInRun[n]` of the 34 hard cases in run n. It agrees with no good case. */
function unstableClient(missedInRun: number[]) {
  let requests = 0;
  return fakeClient((request) => {
    if (!isVerifierRequest(request)) return "no JSON";
    const run = Math.floor(requests++ / CASES);
    const position = undetected.findIndex((candidate) => isAbout(request, candidate));
    const isMissed = position !== -1 && position < missedInRun[run]!;
    return isMissed ? honestVerdict(request, undetected) : REJECT_ALL;
  });
}

describe("repeated verifier runs", () => {
  test("the report has the range, each run and the cases with different verdicts", async () => {
    const client = unstableClient([0, 3, 0]);
    const report = await evaluate(client, 3);

    // The generator runs one time: 6 batches, and one repair request for each.
    expect(client.requests).toHaveLength(12 + 3 * CASES);
    expect(report.verifier.runs.map((run) => valuesOf(run).catch_rate)).toEqual([1, 31 / 34, 1]);
    expect(report.verifier.ranges.find(({ name }) => name === "catch_rate")).toMatchObject({
      mean: expect.closeTo(0.9706, 3),
      min: 31 / 34,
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
    expect(table).toContain("| Verifier: catch rate | 97% (91% to 100%, 3 runs) |");
    // The interval uses only the 31 of 34 of the worst run.
    expect(table).toContain("| Verifier: catch rate, 95% interval | 77% to 97% (31/34) |");
    // Run 2 is the worst run.
    expect(table).toContain(
      "| Verifier: wrong questions, worst run | 3 accepted, 31 rejected, 0 no answer |",
    );
    expect(table).toContain("| Verifier: cases with a changed verdict | 3 |");
    expect(table).toContain("| Verifier: cases with an outage | 0 |");
  });

  test("the interval of each rate uses its worst run", async () => {
    const report = await evaluate(rejectEverything());
    const counts = (accepted: number, rejected: number, missing = 0) => ({
      accepted,
      rejected,
      "no answer": missing,
    });
    const runs = [
      { wrong: counts(0, 12), good: counts(46, 2) },
      { wrong: counts(0, 6, 6), good: counts(24, 24) },
      { wrong: counts(0, 9, 3), good: counts(47, 1) },
    ].map((matrix) => ({ ...report.verifier.runs[0]!, matrix }));
    const table = formatReports([{ ...report, verifier: { ...report.verifier, runs } }]);
    // The highest false rejection rate, and for equal catch rates the run with the fewest answers
    expect(table).toMatch(/false rejection rate, 95% interval \| .* \(24\/48\) \|/);
    expect(table).toMatch(/catch rate, 95% interval \| 61% to 100% \(6\/6\) \|/);
  });

  test("an outage is not a changed verdict", async () => {
    let requests = 0;
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ < 5 ? new Error("503") : REJECT_ALL;
    });
    const report = await evaluate(client, 2);
    expect(report.verifier.changedVerdicts).toEqual([]);
    expect(report.verifier.casesWithOutage).toHaveLength(5);
    expect(report.verifier.casesWithOutage[0]!.verdicts).toEqual(["unavailable", "disagrees"]);
    const table = formatReports([report]);
    expect(table).toContain("| Verifier: cases with a changed verdict | 0 |");
    expect(table).toContain("| Verifier: cases with an outage | 5 |");
  });

  test("an answer that is not clear counts as a rejection in each measure", async () => {
    let requests = 0;
    // The second run finds the same answers as the first run, but it names a problem with each one.
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      const problem = requests++ < CASES ? "" : "It is short.";
      return honestVerdict(request, [...seeds, ...paired, ...undetected]).replaceAll(
        '"problem":""',
        `"problem":"${problem}"`,
      );
    });
    const { runs, changedVerdicts } = (await evaluate(client, 2)).verifier;
    expect(runs.map(valuesOf)).toMatchObject([
      { false_rejection_rate: 0, unclear_decision_rate: 0 },
      { catch_rate: 1, false_rejection_rate: 1 },
    ]);
    // Each good question is a wrong verdict of the second run, and no wrong question is one.
    expect(runs[1]!.wrongVerdicts).toHaveLength(CASES - HARD);
    const accepted = runs[0]!.matrix.good.accepted + runs[0]!.matrix.wrong.accepted;
    expect(accepted).toBeGreaterThan(CASES - HARD);
    expect(changedVerdicts).toHaveLength(accepted);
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

describe("the catch rate of each error kind", () => {
  test("counts the verdicts of all runs, and skips a case without an answer", async () => {
    const wrongScope = [...badSet, ...contextTraps]
      .filter(({ errorKind }) => errorKind === "scope_word")
      .map(({ candidate }) => candidate as Candidate);
    let requests = 0;
    // The first run accepts each wrong scope. The second run gives no answer for the first one.
    const client = fakeClient((request) => {
      const run = Math.floor(requests++ / CASES);
      const position = wrongScope.findIndex((candidate) => isAbout(request, candidate));
      if (run === 0 && position !== -1) return honestVerdict(request, wrongScope);
      return run === 1 && position === 0 ? new Error("503") : REJECT_ALL;
    });
    const report = await measure(client, { only: "verifier", repeat: 2 });
    const table = formatReports([report, { ...report, model: "other-model" }]);
    expect(table).toContain("| Catch rate for each error kind | fake-model | other-model |");
    expect(table).toContain("| `scope_word` | 43% (3/7) | 43% (3/7) |");
    expect(table).toContain("| `missing_option` | 100% (8/8) | 100% (8/8) |");
    const { catchRateByKind } = report.verifier!;
    expect(catchRateByKind.map(({ kind }) => kind)).toEqual(ERROR_KINDS);
  });

  test("is not in a report without a finished verifier run", async () => {
    const client = fakeClient(() => new RateLimitedError("Daily limit", 0));
    const report = await measure(client, { only: "verifier" });
    expect(formatReports([report])).not.toContain("error kind");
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
      return position === HARD ? new Error("503") : REJECT_ALL;
    });
    const report = await evaluate(client);
    const [run] = report.verifier.runs;
    expect(run!.matrix).toEqual({
      wrong: { accepted: 2, rejected: 29, "no answer": 3 },
      good: { accepted: 0, rejected: 70, "no answer": 1 },
    });
    // The rate skips the 3 cases without an answer.
    expect(run!.evaluations).toContainEqual({
      name: "catch_rate",
      value: 29 / 31,
      comment: "29/31",
    });
    const table = formatReports([report]);
    expect(table).toContain(
      "| Verifier: wrong questions, worst run | 2 accepted, 29 rejected, 3 no answer |",
    );
    expect(table).toContain("| fake-model, run 1 (worst): wrong | 2 | 29 | 3 |");
    expect(table).toContain("| fake-model, run 1 (worst): good | 0 | 70 | 1 |");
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
  const result = (id: string, status: Verdict["status"], pairOf?: string) => ({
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

  test("an answer that is not clear rejects the question, as in production", async () => {
    const itemResults = [
      result("one", "unclear"),
      result("two", "disagrees"),
      result("one-pair", "agrees", "one"),
      result("two-pair", "unclear", "two"),
    ];
    expect((await pairAccuracy({ itemResults }))[0]).toMatchObject({ comment: "1/2" });
  });

  test("a model that rejects each question has a perfect catch rate and no correct pair", async () => {
    const table = formatReports([await evaluate(rejectEverything())]);
    expect(table).toContain("| Verifier: catch rate | 100% (34/34) |");
    expect(table).toContain("| Verifier: pairs with two correct verdicts | 0% (0/33) |");
    expect(table).toContain("| Verifier: pairs without two verdicts | 0% (0/33) |");
  });
});

describe("a stop on the rate limit", () => {
  const limitedAfter = (answers: number) => {
    let requests = 0;
    return fakeClient((request) => {
      if (requests++ >= answers) return new RateLimitedError("Daily limit", 0);
      return isVerifierRequest(request) ? REJECT_ALL : JSON.stringify({ questions: seeds });
    });
  };

  test("in the second verifier run keeps the first one", async () => {
    const report = await evaluate(limitedAfter(6 + CASES + 10), 3);
    expect(report.partial).toBe(
      "The verifier experiment stopped in run 2 of 3, at item 13 of 105.",
    );
    expect(report.verifier.runs).toHaveLength(1);
    expect(report.verifier.unfinishedRun).toMatchObject({ items: 13 });
    const table = formatReports([report]);
    expect(table).toContain("| Measure | fake-model (PARTIAL) |");
    expect(table).toContain("| Verifier: catch rate | 100% (34/34) |");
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

describe("one experiment", () => {
  test("the generator alone calls no verifier", async () => {
    const client = honestClient(seeds);
    const report = await measure(client, { only: "generator", repeat: 3 });
    expect(report).toMatchObject({ partial: null, verifier: null });
    expect(client.requests).toHaveLength(6);
    const table = formatReports([report]);
    expect(table).toContain("| Generator: candidates | 39 |");
    expect(table).not.toContain("erifier");
  });

  test("the verifier alone calls no generator, and the set of the pairs has 69 cases", async () => {
    const client = rejectEverything();
    const options = { only: "verifier", cases: verifierSets.pairs, repeat: 2 } as const;
    const report = await measure(client, options);
    expect(report).toMatchObject({ partial: null, generator: null, verifier: { caseCount: 69 } });
    expect(client.requests).toHaveLength(2 * 69);
    const table = formatReports([report]);
    expect(table).toContain("| Verifier: cases per run | 69 |");
    expect(table).toContain("| fake-model, run 2: good | 0 | 35 | 0 |");
    expect(table).not.toContain("Generator");
  });
});

describe("the gate", () => {
  const TOO_FEW = "has answers for fewer than half of its cases in one or more runs";
  const limits = { minCatchRate: 0.9, maxFalseRejection: 1, maxUnansweredRate: 0.1 };
  const noLimits = {
    minCatchRate: undefined,
    maxFalseRejection: undefined,
    maxUnansweredRate: undefined,
  };

  test("a rate outside its limit is only a warning, and the worst run decides", async () => {
    const report = await evaluate(unstableClient([0, 6, 0]), 3);
    expect(gateFailures(report)).toEqual([]);
    expect(gateWarnings(report, limits)).toEqual([
      expect.stringMatching(/^fake-model: catch_rate is 0\.823\d*, minimum 0\.9$/),
    ]);
    expect(gateWarnings(report, { ...limits, minCatchRate: 0.75 })).toEqual([]);
    expect(gateWarnings(report, noLimits)).toEqual([]);
  });

  test("the maximum of the other rates decides", async () => {
    let requests = 0;
    // The first run has no answer for 4 wrong questions and 7 good ones.
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      const position = requests++;
      return position < 4 || (position >= HARD && position < HARD + 7)
        ? new Error("503")
        : REJECT_ALL;
    });
    const report = await evaluate(client, 3);
    expect(gateWarnings(report, { ...limits, maxFalseRejection: 0.9 })).toEqual([
      "fake-model: false_rejection_rate is 1, maximum 0.9",
      expect.stringMatching(/^fake-model: unanswered_rate is 0\.104\d+, maximum 0\.1$/),
    ]);
    expect(gateFailures(report)).toEqual([]);
  });

  test("a rate that one run does not have is a failure, also without a limit", async () => {
    let requests = 0;
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ < HARD ? new Error("503") : REJECT_ALL;
    });
    const report = await evaluate(client, 2);
    expect(gateFailures(report)).toEqual([`fake-model: catch_rate ${TOO_FEW}`]);
  });

  test("a rate with answers for fewer than half of its cases is a failure", async () => {
    const answering = (answers: number) => {
      let requests = 0;
      return fakeClient((request) => {
        if (!isVerifierRequest(request)) return "no JSON";
        const position = requests++;
        return position >= answers && position < HARD ? new Error("503") : REJECT_ALL;
      });
    };
    const poor = await evaluate(answering(1));
    expect(gateFailures(poor)).toEqual([`fake-model: catch_rate ${TOO_FEW}`]);
    const table = formatReports([poor]);
    expect(table).toContain("| Verifier: catch rate | 100% (1/1), NOT RELIABLE |");
    expect(table).toMatch(/\| Verifier: catch rate, 95% interval \| .* \(1\/1\), NOT RELIABLE \|/);
    expect(table).toContain("| Verifier: false rejection rate | 100% (71/71) |");

    expect(gateFailures(await evaluate(answering(16)))).toHaveLength(1);
    const half = await evaluate(answering(17));
    expect(gateFailures(half)).toEqual([]);
    expect(formatReports([half])).not.toContain("NOT RELIABLE");
  });

  test("a model without an answer fails for both rates", async () => {
    const report = await evaluate(fakeClient(() => new Error("503")));
    expect(gateFailures(report)).toEqual([
      `fake-model: catch_rate ${TOO_FEW}`,
      `fake-model: false_rejection_rate ${TOO_FEW}`,
    ]);
  });

  test("a critical case that the verifier accepts in one run is a failure", async () => {
    const cases = verifierSets.complete.map((item, index) =>
      index < 2 ? { ...item, input: { ...item.input, critical: true } } : item,
    );
    // The verifier accepts the first hard case only in run 2.
    const report = await evaluate(unstableClient([0, 1, 0]), 3, cases);
    expect(gateFailures(report)).toEqual([
      `fake-model: the verifier accepted the critical case ${cases[0]!.input.id}`,
    ]);
    expect(gateFailures(await evaluate(unstableClient([0, 0, 0]), 3, cases))).toEqual([]);
    // Without the mark, the same verdicts are no failure.
    expect(gateFailures(await evaluate(unstableClient([0, 1, 0]), 3))).toEqual([]);
  });

  test("a critical case without an answer is not an accepted case", async () => {
    const cases = verifierSets.complete.map((item, index) =>
      index === 0 ? { ...item, input: { ...item.input, critical: true } } : item,
    );
    let requests = 0;
    const client = fakeClient((request) => {
      if (!isVerifierRequest(request)) return "no JSON";
      return requests++ === 0 ? new Error("503") : REJECT_ALL;
    });
    const report = await evaluate(client, 1, cases);
    expect(report.verifier.runs[0]!.matrix.wrong["no answer"]).toBe(1);
    expect(gateFailures(report)).toEqual([]);
  });

  test("the mark `critical` of the JSON file reaches the case", () => {
    const [first, second] = badSet.filter(({ gate }) => gate === "verifier");
    const cases = hardCasesOf([{ ...first!, critical: true }, second!]);
    expect(cases.map(({ input }) => input.critical)).toEqual([true, false]);
  });

  test("a report without the verifier experiment fails", async () => {
    const report = await measure(honestClient(seeds), { only: "generator" });
    expect(gateFailures(report)).toEqual(["fake-model: the verifier experiment did not run"]);
  });
});
