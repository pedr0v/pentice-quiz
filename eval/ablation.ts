import { type Evaluation, share } from "./experiment.ts";
import type { Label, LabeledEntry, Outcome } from "./review.ts";

/*
 * What the bank has with and without the verifier. Both banks come from the same candidates of one
 * run. The difference is the work of the verifier and also its outages: production rejects a
 * candidate without a verdict. No LLM call is necessary.
 */

export const banksOf = (entries: readonly LabeledEntry[]) => ({
  without: entries.filter(({ isInBankWithoutVerifier }) => isInBankWithoutVerifier),
  with: entries.filter(({ verifier }) => verifier === "accepted"),
});

const countLabel = (entries: readonly LabeledEntry[], label: Label) =>
  entries.filter((entry) => entry.label === label).length;

const countLabels = (entries: readonly LabeledEntry[]) => ({
  ok: countLabel(entries, "ok"),
  wrong: countLabel(entries, "wrong"),
  poor: countLabel(entries, "poor"),
});

export function measureBank(bank: readonly LabeledEntry[], sectionCount: number) {
  const { ok, wrong, poor } = countLabels(bank);
  // Two buildings can have a section with the same name.
  const usable = new Set(
    bank
      .filter(({ label }) => label === "ok")
      .map(({ building, section }) => `${building}: ${section.name}`),
  );
  const evaluations: Evaluation[] = [
    ...share("wrong_in_bank", wrong, bank.length),
    ...share("poor_in_bank", poor, bank.length),
    ...share("usable_section_coverage", usable.size, sectionCount),
  ];
  return { questions: bank.length, ok, wrong, poor, evaluations };
}

/** What the verifier stopped, and what it cost. A good question has the label `ok`. */
export function measureVerifier(entries: readonly LabeledEntry[]) {
  const withOutcome = (outcome: Outcome) => entries.filter(({ verifier }) => verifier === outcome);
  const rejected = withOutcome("rejected");
  const goodRejected = countLabel(rejected, "ok");
  const good = countLabel(withOutcome("accepted"), "ok") + goodRejected;
  return {
    wrongStopped: countLabel(rejected, "wrong"),
    goodRejected,
    noAnswer: countLabels(withOutcome("no answer")),
    duplicates: entries.filter(({ verifier }) => verifier === null).length,
    evaluations: [
      ...share("rejections_that_were_good", goodRejected, rejected.length),
      ...share("good_questions_rejected", goodRejected, good),
    ],
  };
}
