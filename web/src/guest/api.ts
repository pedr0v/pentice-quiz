import type { viewAttempt, viewHouseRules, viewInvite } from "../../../src/attempts/attempts.ts";
import type { OptionId } from "../../../src/domain/question.ts";
import {
  RULE_UPDATE_ERRORS,
  type RuleChangesView,
  type SeenRuleChanges,
} from "../../../src/rule-updates/contract.ts";
import { ApiError, callApi } from "../shared/api.ts";

// The types come from the functions that build the answers, so the two sides cannot differ.
export type InviteView = ReturnType<typeof viewInvite> & { ruleChanges: RuleChangesView | null };
export type HouseRulesView = ReturnType<typeof viewHouseRules>;
export type AttemptView = ReturnType<typeof viewAttempt>;
export type SubmittedAttempt = Extract<AttemptView, { result: unknown }>;
export type { OptionId };

export function guestApi(token: string) {
  return {
    invite: () => callApi<InviteView>(token, "GET", "/api/invite"),
    rules: () => callApi<HouseRulesView>(token, "GET", "/api/rules"),
    /**
     * Records the list with this fingerprint as known. Returns the list that the guest must see now.
     * If the list changed in the meantime, the server records nothing and returns the new one.
     */
    seeRuleChanges: async (fingerprint: string): Promise<RuleChangesView | null> => {
      try {
        const path = "/api/rule-changes/seen";
        const seen = await callApi<SeenRuleChanges>(token, "POST", path, { fingerprint });
        return seen.ruleChanges;
      } catch (error) {
        if (error instanceof ApiError && error.code === RULE_UPDATE_ERRORS.moved) {
          return (error.details as SeenRuleChanges).ruleChanges;
        }
        throw error;
      }
    },
    attempt: (id: string) => callApi<AttemptView>(token, "GET", `/api/attempts/${id}`),
    start: (retake: boolean) => callApi<AttemptView>(token, "POST", "/api/attempts", { retake }),
    saveAnswer: (id: string, position: number, optionIds: OptionId[]) =>
      callApi<unknown>(token, "PUT", `/api/attempts/${id}/answers/${position}`, { optionIds }),
    submit: (id: string) => callApi<AttemptView>(token, "POST", `/api/attempts/${id}/submit`),
  };
}

export type GuestApi = ReturnType<typeof guestApi>;
