import { startActiveObservation } from "@langfuse/tracing";
import { z } from "zod";
import type { Dependencies } from "../dependencies.ts";
import { parseExactJson } from "../domain/json-output.ts";
import { askWithFallback, type LlmCall } from "../llm/ask.ts";
import { type LlmClient, RateLimitedError } from "../llm/client.ts";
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
 * Suggests the audience of each rule. A rule without a valid answer has no suggestion. `rulesRead` is
 * the number of rules that a call contained, because the run can stop at the call limit. An error
 * of a model is no error of this function, because the desk is complete without a suggestion.
 */
export async function suggestAudiences(
  { llm, config, log }: Pick<Dependencies, "llm" | "config" | "log">,
  rules: readonly RuleToRead[],
): Promise<{ suggestions: AudienceSuggestion[]; rulesRead: number }> {
  if (llm === null || rules.length === 0) return { suggestions: [], rulesRead: 0 };
  // The task is to read, so the models are the ones of the verifier. An answer for 40 rules is longer
  // than a verdict, so the time limit is the one of the generator.
  const { client, hitRateLimit } = watchRateLimits(llm.client);
  const reader = { client, models: llm.verifierModels, timeoutMs: llm.timeoutMs };

  return startActiveObservation("suggest_audiences", async (trace) => {
    const suggestions: AudienceSuggestion[] = [];
    const failures: Failure[] = [];
    let calls = 0;
    let rulesRead = 0;
    for (const batch of toBatches(rules)) {
      if (calls >= config.maxLlmCallsPerRun) {
        failures.push({ outcome: "call_limit", calls: 0 });
        break;
      }
      const answer = await askForAudiences(reader, batch);
      rulesRead += batch.length;
      for (const { model, outcome } of answer.calls) {
        const isLimited = hitRateLimit[calls++]!;
        if (outcome !== "ok") addFailure(failures, model, isLimited ? "rate_limited" : outcome);
      }
      suggestions.push(...answer.suggestions);
      // The next batch would only wait again.
      if (answer.isRateLimited) break;
    }
    const counts = { rules: rules.length, suggested: suggestions.length };
    trace.update({ metadata: counts, output: suggestions });
    log({
      event: "audience_suggestions_finished",
      ...counts,
      calls,
      ...(failures.length === 0 ? {} : { failures }),
    });
    return { suggestions, rulesRead };
  });
}

/**
 * The failed calls of a run, for the log. It has no error text, because the text can quote the answer
 * of a model, and the house rules can control that answer.
 */
type Failure = {
  /** The call limit is not the failure of a model. */
  model?: string;
  outcome: "invalid_output" | "error" | "rate_limited" | "call_limit";
  calls: number;
};

function addFailure(failures: Failure[], model: string, outcome: Failure["outcome"]): void {
  const same = failures.find((failure) => failure.model === model && failure.outcome === outcome);
  if (same) same.calls++;
  else failures.push({ model, outcome, calls: 1 });
}

/** Notes for each call, in order, if the provider refused it with HTTP 429. */
function watchRateLimits(client: LlmClient): { client: LlmClient; hitRateLimit: boolean[] } {
  const hitRateLimit: boolean[] = [];
  const watched: LlmClient = {
    waitForTurn: (model, delayMs) => client.waitForTurn(model, delayMs),
    async complete(request) {
      const index = hitRateLimit.push(false) - 1;
      try {
        return await client.complete(request);
      } catch (error) {
        hitRateLimit[index] = error instanceof RateLimitedError;
        throw error;
      }
    },
  };
  return { client: watched, hitRateLimit };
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
