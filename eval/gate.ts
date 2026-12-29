import type { Config } from "../src/config.ts";
import type { ModelReport, VerifierReport } from "./report.ts";

const hasDataInEachRun = ({ ranges, runs }: VerifierReport, name: string) =>
  ranges.find((range) => range.name === name)?.runs.length === runs.length;

/**
 * The hard conditions of the gate. They do not depend on a limit, so noise does not decide. The
 * caller stops before the gate if a report is incomplete.
 */
export function gateFailures({ model, verifier }: ModelReport): string[] {
  if (verifier === null) return [`${model}: the verifier experiment did not run`];
  const withoutData = ["catch_rate", "false_rejection_rate", "unanswered_rate"].filter(
    (name) => !hasDataInEachRun(verifier, name),
  );
  const critical = new Set(verifier.runs.flatMap(({ acceptedCritical }) => acceptedCritical));
  return [
    ...withoutData.map((name) => `${model}: ${name} has no data in one or more runs`),
    ...[...critical].map((id) => `${model}: the verifier accepted the critical case ${id}`),
  ];
}

/**
 * The soft conditions. With 12 hard cases, one case is 8 points, so a rate outside its limit is only
 * a warning. The worst run decides, because the app gets one run and not the mean.
 */
export function gateWarnings(
  { model, verifier }: ModelReport,
  { minCatchRate, maxFalseRejection, maxUnansweredRate }: Config["evalLimits"],
): string[] {
  const rate = (name: string) => verifier?.ranges.find((item) => item.name === name);
  const warnings: string[] = [];
  const catchRate = rate("catch_rate")?.min;
  if (catchRate !== undefined && minCatchRate !== undefined && catchRate < minCatchRate) {
    warnings.push(`${model}: catch_rate is ${catchRate}, minimum ${minCatchRate}`);
  }
  const maximums = {
    false_rejection_rate: maxFalseRejection,
    unanswered_rate: maxUnansweredRate,
  };
  for (const [name, maximum] of Object.entries(maximums)) {
    const value = rate(name)?.max;
    if (value !== undefined && maximum !== undefined && value > maximum) {
      warnings.push(`${model}: ${name} is ${value}, maximum ${maximum}`);
    }
  }
  return warnings;
}
