import { expect } from "vitest";
import { type AnnexBuilding, annexMarkdown } from "../../eval/sets.ts";
import { queryAll } from "../../src/db/database.ts";
import type {
  Audience,
  BookingInput,
  BookingView,
  RuleChange,
  RuleChangesView,
  RuleSide,
  RuleUpdatesView,
} from "../../src/rule-updates/contract.ts";
import type { LlmClient } from "../../src/llm/client.ts";
import { testApp } from "./test-app.ts";

/** Replaces one text of a document. The test fails if the text is not there. */
export function replaced(markdown: string, before: string, after: string): string {
  expect(markdown).toContain(before);
  return markdown.replace(before, () => after);
}

export const sideText = (side: RuleSide | null) =>
  side && side.parts.map(({ text }) => text).join("");

/** Each change as [old text, new text]. */
export const texts = (changes: readonly RuleChange[] | undefined) =>
  changes?.map(({ before, now }) => [sideText(before), sideText(now)]);

const CAR =
  /\bspots?\b|Vehicles|Street parking|A car parked|parking space|second car|resident's numbered|no garage/;

/** The audience that a person gives to each rule of the annex files. */
export function annexAudience(rule: string): Audience {
  if (CAR.test(rule)) return "car";
  if (/^(Dogs|Cats)/.test(rule)) return "pet";
  if (/^(Guests under|Children under)/.test(rule)) return "children";
  return "everyone";
}

/** The app with one annex building, and short names for the calls of the rule updates. */
export async function ruleUpdatesApp(
  annex: AnnexBuilding = "harbor-lofts",
  env?: Record<string, string>,
  client?: LlmClient,
) {
  const app = testApp({ env, client });
  const { slug, source } = await app.registerAnnex(annex);
  const path = `/api/buildings/${slug}`;
  const original = annexMarkdown(annex);

  /** The building publishes a text, and operations reads it. One minute passes. */
  async function publish(markdown: string) {
    app.wait(1);
    source.markdown = markdown;
    expect((await app.ops("POST", `${path}/refresh`)).status).toBe(200);
  }

  /** Creates an invite with the fields of its booking and returns the token. */
  async function book(guestRef: string, fields: BookingInput & { expiresAt?: string } = {}) {
    const { status, body } = await app.ops("POST", `${path}/invites`, { guestRef, ...fields });
    expect(status).toBe(201);
    return new URL(body.url).hash.slice(1);
  }

  const updates = async (): Promise<RuleUpdatesView> =>
    (await app.ops("GET", `${path}/rule-updates`)).body;

  /** A person decides each rule of the review list that has no audience. */
  async function decideAll(audienceOf: (rule: string) => Audience = annexAudience) {
    const { review } = await updates();
    const rules = review
      .flatMap(({ before, now }) => [before, now])
      .filter((rule) => rule !== null)
      .filter(({ audience }) => audience === null);
    const decisions = [
      ...new Map(
        rules.map((rule) => {
          const { ruleKey, fingerprint } = rule;
          return [fingerprint, { ruleKey, fingerprint, audience: audienceOf(sideText(rule)!) }];
        }),
      ).values(),
    ];
    // As the desk does: one body has 16 KB at most.
    for (let start = 0; start < decisions.length; start += 80) {
      const part = decisions.slice(start, start + 80);
      const { status } = await app.ops("POST", `${path}/rule-audiences`, { decisions: part });
      expect(status).toBe(200);
    }
  }

  /** Publishes a text, and a person decides its review list. */
  async function publishReviewed(markdown: string) {
    await publish(markdown);
    await decideAll();
  }

  const change = async (guestRef: string, input: BookingInput): Promise<BookingView> =>
    (await app.ops("PUT", `${path}/bookings/${guestRef}`, input)).body;

  /** The list of the guest notice, or null. */
  const notice = async (token: string): Promise<RuleChangesView | null> =>
    (await app.call("GET", "/api/invite", token)).body.ruleChanges;

  const gotIt = (token: string, fingerprint: string) =>
    app.call("POST", "/api/rule-changes/seen", token, { fingerprint });

  /** The bookings with a pending update. */
  const pending = async () => (await updates()).ready.map(({ booking }) => booking.guestRef);

  const copyText = (guestRef: string, fingerprint: string) =>
    app.ops("POST", `${path}/rule-updates/handoffs`, { guestRef, fingerprint });
  const closeHandoff = (id: number, action: "sent" | "discard") =>
    app.ops("POST", `${path}/rule-updates/handoffs/${id}/${action}`);

  const deliveries = (guestRef: string) =>
    queryAll<{ channel: string; document: number }>(
      app.deps.db,
      `SELECT channel, document_id AS document FROM rule_deliveries
       WHERE guest_ref = :guestRef ORDER BY id`,
      { guestRef },
    ).map(({ channel, document }) => `${channel} ${document}`);

  return {
    ...app,
    slug,
    path,
    source,
    original,
    publish,
    publishReviewed,
    book,
    updates,
    decideAll,
    change,
    notice,
    gotIt,
    pending,
    copyText,
    closeHandoff,
    deliveries,
  };
}
