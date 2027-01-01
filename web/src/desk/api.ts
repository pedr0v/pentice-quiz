import type { Building } from "../../../src/db/buildings.ts";
import type { StrategyName } from "../../../src/generation/strategies.ts";
import type { Job } from "../../../src/jobs/queue.ts";
import type { listGuestResults } from "../../../src/operations/guest-results.ts";
import type { listMissedQuestions } from "../../../src/operations/missed-questions.ts";
import type {
  listGenerationRuns,
  listQuestionBank,
} from "../../../src/operations/question-bank.ts";
import type {
  AudienceDecisions,
  BookingInput,
  BookingView,
  CreatedHandoff,
  RuleUpdatesView,
} from "../../../src/rule-updates/contract.ts";
import { callApi } from "../shared/api.ts";

export type BuildingView = Omit<Building, "id" | "currentDocumentId"> & {
  activeQuestions: number;
  ready: boolean;
};
export type GuestPage = ReturnType<typeof listGuestResults>;
export type GuestResult = GuestPage["guests"][number];
export type MissedQuestions = ReturnType<typeof listMissedQuestions>;
export type MissedQuestion = MissedQuestions["questions"][number];
export type BankQuestion = ReturnType<typeof listQuestionBank>[number];
export type RunPage = ReturnType<typeof listGenerationRuns>;
export type CreatedInvite = { id: number; guestRef: string; expiresAt: string; url: string };
export type { Job, StrategyName };

/** The API refuses a body of more than 16 KB, and one decision has about 190 bytes. */
const DECISIONS_PER_CALL = 80;

/**
 * The decisions of one rule stay together. After the first part, a rule with a decision can leave the
 * review list, and the server would then refuse a second approval of it.
 */
function toParts(decisions: AudienceDecisions["decisions"]): AudienceDecisions["decisions"][] {
  const parts: AudienceDecisions["decisions"][] = [[]];
  for (const group of Map.groupBy(decisions, ({ ruleKey }) => ruleKey).values()) {
    if (parts.at(-1)!.length + group.length > DECISIONS_PER_CALL) parts.push([]);
    parts.at(-1)!.push(...group);
  }
  return parts.filter((part) => part.length > 0);
}

export function deskApi(token: string) {
  const get = <T>(path: string) => callApi<T>(token, "GET", `/api${path}`);
  const post = <T>(path: string, body: object = {}) =>
    callApi<T>(token, "POST", `/api${path}`, body);
  const put = <T>(path: string, body: object) => callApi<T>(token, "PUT", `/api${path}`, body);
  return {
    buildings: () => get<{ buildings: BuildingView[] }>("/buildings"),
    addBuilding: (url: string) => post<BuildingView>("/buildings", { url }),
    readRules: (slug: string) => post<BuildingView>(`/buildings/${slug}/refresh`),
    createInvite: (slug: string, guestRef: string, booking: BookingInput) =>
      post<CreatedInvite>(`/buildings/${slug}/invites`, { guestRef, ...booking }),
    revokeInvite: (id: number) => post<unknown>(`/invites/${id}/revoke`),
    bookings: (slug: string) => get<{ bookings: BookingView[] }>(`/buildings/${slug}/bookings`),
    saveBooking: (slug: string, guestRef: string, booking: BookingInput) =>
      put<BookingView>(`/buildings/${slug}/bookings/${encodeURIComponent(guestRef)}`, booking),
    setTimeZone: (slug: string, timeZone: string) =>
      put<unknown>(`/buildings/${slug}/time-zone`, { timeZone }),
    ruleUpdates: (slug: string) => get<RuleUpdatesView>(`/buildings/${slug}/rule-updates`),
    /** Each decision is complete alone, so an error between two calls leaves no wrong state. */
    decideAudiences: async (slug: string, { decisions }: AudienceDecisions): Promise<void> => {
      for (const part of toParts(decisions)) {
        await post<{ decided: number }>(`/buildings/${slug}/rule-audiences`, { decisions: part });
      }
    },
    /** Records that a person copies the text of the list with this fingerprint. */
    createHandoff: (slug: string, guestRef: string, fingerprint: string) =>
      post<CreatedHandoff>(`/buildings/${slug}/rule-updates/handoffs`, { guestRef, fingerprint }),
    markAsSent: (slug: string, id: number) =>
      post<unknown>(`/buildings/${slug}/rule-updates/handoffs/${id}/sent`),
    discardHandoff: (slug: string, id: number) =>
      post<unknown>(`/buildings/${slug}/rule-updates/handoffs/${id}/discard`),
    /** The first page, or the page after the cursor. */
    guests: (slug: string, cursor: string | null) =>
      get<GuestPage>(
        `/buildings/${slug}/attempts${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
      ),
    missed: (slug: string) => get<MissedQuestions>(`/buildings/${slug}/missed-questions`),
    questions: (slug: string) => get<{ questions: BankQuestion[] }>(`/buildings/${slug}/questions`),
    retireQuestion: (id: number, reason: string) =>
      post<unknown>(`/questions/${id}/retire`, { reason }),
    /** The newest runs. The desk needs no older page, because the totals include all runs. */
    runs: (slug: string) => get<RunPage>(`/buildings/${slug}/generations`),
    startRun: (slug: string, strategy: StrategyName) =>
      post<{ queued: boolean }>(`/buildings/${slug}/generations`, { strategy }),
    jobs: (slug: string) => get<{ jobs: Job[] }>(`/jobs?building=${slug}`),
  };
}

export type DeskApi = ReturnType<typeof deskApi>;
