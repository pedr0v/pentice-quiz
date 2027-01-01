import { startActiveObservation } from "@langfuse/tracing";
import { z } from "zod";
import type { Dependencies } from "../dependencies.ts";
import { parseExactJson } from "../domain/json-output.ts";
import { askWithFallback, type LlmCall } from "../llm/ask.ts";
import type { LlmClient } from "../llm/client.ts";
import { type Audience, AUDIENCES } from "../rule-updates/contract.ts";
import { audienceMessages } from "./prompt.ts";
import { hasSubjectWord } from "./words.ts";

export type RuleToRead = { ruleKey: string; section: string; text: string };

/** It only fills the form of the desk. A person decides the audience. */
export type AudienceSuggestion = {
  ruleKey: string;
  audience: Audience;
  /** `<provider>:<model>` */
  model: string;
};

/** A longer list makes the answer slow, and a model then leaves out rules. */
export const MAX_RULES_PER_CALL = 40;

/**
 * Suggests the audience of each rule. A rule without a valid answer is not in the result. An error
 * of a model is no error of this function, because the desk is complete without a suggestion.
 */
export async function suggestAudiences(
  { llm, config, log }: Pick<Dependencies, "llm" | "config" | "log">,
  rules: readonly RuleToRead[],
): Promise<AudienceSuggestion[]> {
  if (llm === null || rules.length === 0) return [];
  // The task is to read, so the models are the ones of the verifier. An answer for 40 rules is longer
  // than a verdict, so the time limit is the one of the generator.
  const reader = { client: llm.client, models: llm.verifierModels, timeoutMs: llm.timeoutMs };

  return startActiveObservation("suggest_audiences", async (trace) => {
    const suggestions: AudienceSuggestion[] = [];
    const errors: string[] = [];
    let calls = 0;
    for (const batch of toBatches(rules)) {
      if (calls >= config.maxLlmCallsPerRun) {
        errors.push(`The run reached its limit of ${config.maxLlmCallsPerRun} LLM calls.`);
        break;
      }
      const answer = await askForAudiences(reader, batch);
      calls += answer.calls.length;
      suggestions.push(...answer.suggestions);
      if (answer.error !== null) errors.push(answer.error);
      // The next batch would only wait again.
      if (answer.isRateLimited) break;
    }
    const counts = { rules: rules.length, suggested: suggestions.length };
    trace.update({ metadata: counts, output: suggestions });
    log({
      event: "audience_suggestions_finished",
      ...counts,
      calls,
      ...(errors.length === 0 ? {} : { error: errors[0] }),
    });
    return suggestions;
  });
}

export function toBatches<Rule>(rules: readonly Rule[]): Rule[][] {
  const count = Math.ceil(rules.length / MAX_RULES_PER_CALL);
  return Array.from({ length: count }, (_, index) =>
    rules.slice(index * MAX_RULES_PER_CALL, (index + 1) * MAX_RULES_PER_CALL),
  );
}

export type Reader = { client: LlmClient; models: readonly string[]; timeoutMs: number };

export type BatchAnswer = {
  suggestions: AudienceSuggestion[];
  /** Null if a model gave a valid answer. */
  error: string | null;
  calls: LlmCall[];
  isRateLimited: boolean;
};

/** Asks for the audiences of one batch. The eval calls it for one model at a time. */
export async function askForAudiences(
  reader: Reader,
  batch: readonly RuleToRead[],
): Promise<BatchAnswer> {
  const schema = answerSchema(batch.length);
  const answer = await askWithFallback({
    ...reader,
    purpose: "verify",
    messages: audienceMessages(batch),
    parse: (output) => parseExactJson(output, schema),
  });
  if (!answer.ok) {
    const { error, calls, isRateLimited } = answer;
    return { suggestions: [], error, calls, isRateLimited };
  }
  const { value, model, calls } = answer;
  const labels = new Map(value.audiences.map(({ rule, audience }) => [rule, audience]));
  const suggestions = batch.flatMap((rule, index) => {
    const label = labels.get(index);
    if (label === undefined) return [];
    return [{ ruleKey: rule.ruleKey, audience: checkWords(label, rule), model }];
  });
  return { suggestions, error: null, calls, isRateLimited: false };
}

/** A subject needs a word in the rule or in its heading. Without one, the model guessed. */
const checkWords = (label: Audience, rule: RuleToRead): Audience =>
  label === "everyone" || hasSubjectWord(label, rule) ? label : "everyone";

/** An answer can leave out a rule, but it cannot name a rule two times or a rule that does not exist. */
const answerSchema = (ruleCount: number) =>
  z.strictObject({
    audiences: z
      .array(
        z.strictObject({
          rule: z
            .int()
            .min(0)
            .max(ruleCount - 1),
          audience: z.enum(AUDIENCES),
        }),
      )
      .min(1)
      .refine((entries) => new Set(entries.map(({ rule }) => rule)).size === entries.length, {
        error: "A rule occurs two times",
      }),
  });
