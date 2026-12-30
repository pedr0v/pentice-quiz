import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createConfirm } from "../../eval/confirm.ts";
import { readLabeledRuns } from "../../eval/label-files.ts";
import { runLocally } from "../../eval/experiment.ts";
import {
  evaluateReplay,
  formatReplay,
  replayCases,
  replayExperiment,
} from "../../eval/replay-experiment.ts";
import { formatReports } from "../../eval/model-table.ts";
import { evaluateModel } from "../../eval/report.ts";
import { verifierSets } from "../../eval/verifier-experiment.ts";
import { createReview, parseReview } from "../../eval/review.ts";
import type { Label } from "../../eval/review.ts";
import type { Candidate } from "../../src/domain/candidate.ts";
import {
  fakeClient,
  honestVerdict,
  isAbout,
  type FakeReply,
  REJECT_ALL,
  isVerifierRequest,
  verdictOf,
} from "../support/fake-llm.ts";
import { answersOf, fillReview, labeledEntry, reviewEntry } from "../support/review-entries.ts";

/** One question for each label. The stored answer is always the first option. */
const run = {
  name: "run-1",
  entries: (["ok", "wrong", "poor"] as const).map((label: Label) => {
    const entry = labeledEntry({ label, verifier: "accepted" });
    return { ...entry, id: label, question: { ...entry.question, prompt: `When: ${label}?` } };
  }),
};
const candidates = run.entries.map(({ question }): Candidate => ({
  section: question.section,
  prompt: question.prompt,
  options: question.options.map(({ text }) => text),
  correct: [0],
  quotes: question.quotes,
}));
const [ok, wrong, poor] = candidates as [Candidate, Candidate, Candidate];

const replay = (answer: (about: Candidate, call: number) => FakeReply, repeat = 1) => {
  let calls = 0;
  const client = fakeClient((request) =>
    answer(
      candidates.find((candidate) => isAbout(request, candidate))!,
      calls++,
    ),
  );
  return evaluateReplay({ client, model: "test:model", timeoutMs: 20, repeat, runs: [run] });
};
const agree = (candidate: Candidate) => {
  const list = candidate.options.map((text, index) => `${index}: ${text}`).join("\n");
  const content = `\nQuestion: ${candidate.prompt}\nOptions:\n${list}`;
  const messages = [{ role: "user" as const, content }];
  return honestVerdict({ model: "", messages, signal: AbortSignal.any([]) }, candidates);
};

test("the report has a rate for each label, and skips a question without an answer", async () => {
  const report = await replay((about) =>
    about === wrong ? REJECT_ALL : about === poor ? new Error("503") : agree(about),
  );
  expect(report.sources).toEqual([{ name: "run-1", labels: { ok: 1, wrong: 1, poor: 1 } }]);
  const text = formatReplay(report);
  for (const line of [
    "run-1: 1 ok, 1 wrong, 1 poor",
    "| `wrong` rejected, the catch rate | 100% (1/1) |",
    "| `wrong` rejected, 95% interval | 21% to 100% |",
    "| `poor` rejected | no data |",
    "| `ok` rejected, the false rejection rate | 0% (0/1) |",
    "| `ok` rejected, 95% interval | 0% to 79% |",
    "| Questions without an answer | 33% (1/3) |",
    "| Mean tokens per question | 120 |",
    "- run-1: wrong: When: wrong?\n  - run 1: rejected. ",
    "- run-1: poor: When: poor?\n  - run 1: no answer. No model gave a valid output.",
    "Rejected questions with the label `ok`:\n- none",
  ]) {
    expect(text).toContain(line);
  }
  expect(text).not.toContain("changed verdict");
});

test("Langfuse gets 1 for a rejected question, 0 for an accepted one and nothing without an answer", async () => {
  const replies = [verdictOf([0], ok.quotes), REJECT_ALL, new Error("503")];
  const client = fakeClient(() => replies.shift()!);
  const verifier = { client, models: ["test:model"], timeoutMs: 20 };
  const { itemResults } = await runLocally(replayExperiment(verifier, replayCases([run])));
  expect(itemResults.map(({ evaluations }) => evaluations)).toEqual([
    [{ name: "rejected", value: 0, comment: expect.stringContaining("is correct") }],
    [{ name: "rejected", value: 1, comment: expect.stringContaining("is not correct") }],
    [],
  ]);
});

test("the report shows each `ok` question that production loses", async () => {
  const labels = ["ok", "ok", "ok", "wrong"] as const;
  const entries = labels.map((label, index) => ({ ...run.entries[0]!, id: `${index}`, label }));
  const unclear = JSON.parse(agree(ok));
  unclear.options[0].problem = "It omits a condition.";
  const replies = [JSON.stringify(unclear), agree(ok), new Error("503"), new Error("503")];
  const client = fakeClient(() => replies.shift()!);
  const input = { client, model: "test:model", timeoutMs: 20, repeat: 1 };
  const report = await evaluateReplay({ ...input, runs: [{ ...run, entries }] });
  const text = formatReplay(report);
  for (const line of [
    "- An `ok` question without an answer is also lost in production",
    "| `ok` rejected, the false rejection rate | 50% (1/2) |",
    "| `ok` rejected with a decision that is not clear | 33% (1/3) |",
    "| `ok` rejected or without an answer | 67% (2/3) |",
    "| Answers with a decision that is not clear | 50% (1/2) |",
    "| `wrong` rejected, the catch rate | no data |",
  ]) {
    expect(text).toContain(line);
  }
  expect(report.runs[0]!.unreliable).toEqual(["wrong", "poor"]);
  expect(text).not.toContain("NOT RELIABLE");
});

test("a rate of fewer than half of the questions has the mark `NOT RELIABLE`", async () => {
  const entries = [0, 1, 2].map((index) => ({ ...run.entries[0]!, id: `${index}` }));
  const replies = [agree(ok), new Error("503"), new Error("503")];
  const client = fakeClient(() => replies.shift()!);
  const input = { client, model: "test:model", timeoutMs: 20, repeat: 1 };
  const text = formatReplay(await evaluateReplay({ ...input, runs: [{ ...run, entries }] }));
  expect(text).toContain("| `ok` rejected, the false rejection rate | 0% (0/1), NOT RELIABLE |");
  expect(text).toContain("| `ok` rejected, 95% interval | 0% to 79%, NOT RELIABLE |");
});

test("each table counts the answers without a valid quote", async () => {
  // The model repairs its first output.
  const invented = verdictOf([0], ["The section does not have this text."]);
  const client = (first: string) => {
    let calls = 0;
    return fakeClient((request) => {
      if (!isVerifierRequest(request)) return JSON.stringify({ questions: [] });
      return calls++ === 0 ? first : REJECT_ALL;
    });
  };
  const input = { client: client(invented), model: "test:model", timeoutMs: 20, repeat: 1 };
  expect(formatReplay(await evaluateReplay({ ...input, runs: [run] }))).toContain(
    "| Answers without a valid quote | 25% (1/4) |",
  );
  const cases = verifierSets.pairs.slice(0, 3);
  const report = await evaluateModel({
    ...input,
    client: client(invented),
    verifierTimeoutMs: 20,
    only: "verifier",
    cases,
  });
  expect(formatReports([report])).toContain(
    "| Verifier: answers without a valid quote | 25% (1/4) |",
  );
  // An answer with another error is not a part of the count.
  const broken = await evaluateReplay({ ...input, client: client("no JSON"), runs: [run] });
  expect(formatReplay(broken)).toContain("| Answers without a valid quote | 0% (0/4) |");
});

test("more than one run shows the changed verdicts and each rejected `ok` question", async () => {
  // The second run rejects the `ok` question.
  const report = await replay(
    (about, call) => (about === ok && call > 2 ? REJECT_ALL : agree(about)),
    2,
  );
  expect(report.changedVerdicts).toMatchObject([
    { id: "run-1: ok", verdicts: ["agrees", "disagrees"] },
  ]);
  const text = formatReplay(report);
  expect(text).toContain("| `ok` rejected, the false rejection rate | 0% (0/1) | 100% (1/1) |");
  expect(text).toContain("Questions with a changed verdict: 1");
  expect(text).toContain("- run-1: ok (changed verdict): When: ok?\n  - run 1: accepted. ");
});

describe("the labeled runs of a folder", () => {
  const folder = () => {
    const path = mkdtempSync(join(tmpdir(), "pentice-quiz-labels-"));
    onTestFinished(() => rmSync(path, { recursive: true }));
    return path;
  };
  /** Writes one run. The quality of each entry is `ok`, and the first answer can be different. */
  function writeRun(path: string, first: string, partial: string | null = null) {
    const entries = [reviewEntry("When does it start?"), reviewEntry("When is it quiet?")];
    const { index, text } = createReview("Title", partial, "seed", entries);
    const filled = fillReview(
      text,
      answersOf(index, ({ id }) => (id === index.entries[0]!.id ? [first, "ok"] : undefined)),
    );
    writeFileSync(join(path, "run.json"), JSON.stringify({ review: index }));
    writeFileSync(join(path, "run.review.txt"), first === "" ? text : filled);
    return { index, filled };
  }

  test("a run without a disagreement needs no confirm file", () => {
    const path = folder();
    writeRun(path, "a");
    expect(readLabeledRuns(path)).toMatchObject({ runs: [{ name: "run" }], leftOut: [] });
  });

  test.each([
    ["the labels are not complete", "", null],
    ["the second label step is missing", "b", null],
    ["the pipeline run is partial", "a", "Stopped"],
  ])("a run is left out if %s", (reason, first, partial) => {
    const path = folder();
    writeRun(path, first, partial);
    expect(readLabeledRuns(path)).toEqual({ runs: [], leftOut: [`run: ${reason}`] });
  });

  test("the second label step decides, and an error in it is not silent", () => {
    const path = folder();
    const { index, filled } = writeRun(path, "b");
    const confirm = createConfirm(index, parseReview(filled, index));
    const file = join(path, "run.confirm.txt");
    writeFileSync(file, confirm.replace(/^confirm:$/m, "confirm: mine"));
    const [labels] = readLabeledRuns(path).runs;
    expect(labels!.entries.map(({ label }) => label)).toEqual(["ok", "ok"]);
    writeFileSync(file, confirm.replace(/^confirm:$/m, "confirm: maybe"));
    expect(() => readLabeledRuns(path)).toThrow('unknown value "maybe"');
  });
});
