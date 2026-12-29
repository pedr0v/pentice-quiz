import { type Outcome, OUTCOMES } from "./review.ts";

/**
 * Counts each class against the answer of the verifier. A rate skips the cases without an answer,
 * so 9 rejected and 3 without an answer give a catch rate of 100%. The matrix shows all 12 cases.
 */
export type ConfusionMatrix<Class extends string> = Record<Class, Record<Outcome, number>>;

export function confusionMatrix<Class extends string>(
  classes: readonly Class[],
  cases: readonly { class: Class; outcome: Outcome }[],
): ConfusionMatrix<Class> {
  const count = (name: Class, outcome: Outcome) =>
    cases.filter((item) => item.class === name && item.outcome === outcome).length;
  const rows = classes.map((name) => [
    name,
    Object.fromEntries(OUTCOMES.map((outcome) => [outcome, count(name, outcome)])),
  ]);
  return Object.fromEntries(rows) as ConfusionMatrix<Class>;
}

type Row = { name: string; counts: Record<Outcome, number> };

/** The rows of one matrix. The prefix names the run if a table has more than one matrix. */
export const matrixRows = <Class extends string>(
  matrix: ConfusionMatrix<Class>,
  prefix = "",
): Row[] =>
  Object.entries<Record<Outcome, number>>(matrix).map(([name, counts]) => ({
    name: `${prefix}${name}`,
    counts,
  }));

export function formatMatrix(title: string, rows: readonly Row[]): string {
  return [
    `| ${title} | Accepted | Rejected | No answer |`,
    "|---|---|---|---|",
    ...rows.map(
      ({ name, counts }) =>
        `| ${name} | ${OUTCOMES.map((outcome) => counts[outcome]).join(" | ")} |`,
    ),
  ].join("\n");
}
