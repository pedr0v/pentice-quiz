import type { viewAttempt, viewHouseRules, viewInvite } from "../../../src/attempts/attempts.ts";
import type { OptionId } from "../../../src/domain/question.ts";
import { callApi } from "../shared/api.ts";

// The types come from the functions that build the answers, so the two sides cannot differ.
export type InviteView = ReturnType<typeof viewInvite>;
export type HouseRulesView = ReturnType<typeof viewHouseRules>;
export type AttemptView = ReturnType<typeof viewAttempt>;
export type SubmittedAttempt = Extract<AttemptView, { result: unknown }>;
export type { OptionId };

export function guestApi(token: string) {
  return {
    invite: () => callApi<InviteView>(token, "GET", "/api/invite"),
    rules: () => callApi<HouseRulesView>(token, "GET", "/api/rules"),
    attempt: (id: string) => callApi<AttemptView>(token, "GET", `/api/attempts/${id}`),
    start: (retake: boolean) => callApi<AttemptView>(token, "POST", "/api/attempts", { retake }),
    saveAnswer: (id: string, position: number, optionIds: OptionId[]) =>
      callApi<unknown>(token, "PUT", `/api/attempts/${id}/answers/${position}`, { optionIds }),
    submit: (id: string) => callApi<AttemptView>(token, "POST", `/api/attempts/${id}/submit`),
  };
}

export type GuestApi = ReturnType<typeof guestApi>;
