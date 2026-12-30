import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createConfirm, parseConfirm } from "./confirm.ts";
import type { PipelineReport } from "./pipeline-experiment.ts";
import { type LabeledEntry, parseReview, type ReviewIndex } from "./review.ts";

/*
 * The files of one pipeline run have one name: `<time>-pipeline.json` has the stored answers,
 * `.review.txt` has the blind answers, and `.confirm.txt` has the second label step.
 */
export const REVIEW_END = ".review.txt";
const CONFIRM_END = ".confirm.txt";

export function readReview(file: string) {
  if (!file.endsWith(REVIEW_END)) {
    throw new Error(`--labels needs a review file. Its name ends with ${REVIEW_END}.`);
  }
  const text = readFile(file, "review file");
  const name = file.slice(0, -REVIEW_END.length);
  const resultFile = `${name}.json`;
  const result = readFile(resultFile, "result file of this review");
  const { review, ...report } = JSON.parse(result) as PipelineReport & { review?: ReviewIndex };
  if (!review) throw new Error(`${resultFile} is not the result of a pipeline run.`);
  return { review, report, labeled: parseReview(text, review), confirmFile: name + CONFIRM_END };
}

type FinalLabels = { entries: LabeledEntry[]; changed: number };

/** The labels after the second step. It returns null if the person did not do that step. */
export function readConfirm(
  file: string,
  review: ReviewIndex,
  labeled: LabeledEntry[],
): FinalLabels | null {
  const text = existsSync(file) ? readFile(file, "confirm file") : null;
  // Only the exact empty file has no work of the person. The parser names each problem of another one.
  if (text !== null && text !== createConfirm(review, labeled)) {
    try {
      return parseConfirm(text, labeled);
    } catch (error) {
      const { message } = error as Error;
      const help =
        "Correct it. If you changed the review file, undo the change, or delete the confirm file to " +
        "start the second step again.";
      throw new Error(`${file} has a problem. ${help}\n${message}`, { cause: error });
    }
  }
  const needsConfirm = labeled.some(({ label }) => label === "wrong");
  return needsConfirm ? null : { entries: labeled, changed: 0 };
}

export type LabeledRun = { name: string; entries: LabeledEntry[] };

/** Finds each complete pipeline run with final labels. `leftOut` has the reason for each other one. */
export function readLabeledRuns(folder: string): { runs: LabeledRun[]; leftOut: string[] } {
  const runs: LabeledRun[] = [];
  const leftOut: string[] = [];
  const files = readdirSync(folder).filter((file) => file.endsWith(REVIEW_END));
  for (const file of files.toSorted()) {
    const name = basename(file, REVIEW_END);
    try {
      const { review, labeled, confirmFile } = readReview(join(folder, file));
      const final = readConfirm(confirmFile, review, labeled);
      if (review.partial !== null) leftOut.push(`${name}: the pipeline run is partial`);
      else if (final === null) leftOut.push(`${name}: the second label step is missing`);
      else runs.push({ name, entries: final.entries });
    } catch (error) {
      // A run that nobody labeled yet is normal. An error in finished labels must not hide a run.
      if (existsSync(join(folder, name + CONFIRM_END))) throw error;
      leftOut.push(`${name}: the labels are not complete`);
    }
  }
  return { runs, leftOut };
}

function readFile(file: string, name: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const { message } = error as Error;
    throw new Error(`The eval cannot read the ${name}. ${message}`, { cause: error });
  }
}
