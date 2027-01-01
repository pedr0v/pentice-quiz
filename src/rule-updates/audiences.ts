import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import { headingsKey } from "../domain/rule-changes.ts";
import { AppError } from "../errors.ts";
import {
  type Audience,
  type AudienceDecisions,
  type DecidedRule,
  type ReviewChange,
  type ReviewRule,
  RULE_UPDATE_ERRORS,
} from "./contract.ts";
import { findRuleUpdates } from "./previews.ts";

type RuleText = { ruleKey: string; section: string; text: string };

/**
 * The rules with an audience, the newest decision first. A rule that waits for the review below a new
 * heading is not in this list, because it needs a decision with the new heading.
 */
export function listDecidedRules(
  db: Database,
  buildingId: number,
  review: readonly ReviewChange[],
): DecidedRule[] {
  const inReview = collectRules(review);
  return queryAll<DecidedRule>(
    db,
    `SELECT rule_key AS ruleKey, section, rule_text AS text, audience, decided_at AS decidedAt
     FROM rule_audiences WHERE building_id = :buildingId AND audience IS NOT NULL
     ORDER BY decided_at DESC, section, rule_text`,
    { buildingId },
  ).filter(({ ruleKey }) => inReview.get(ruleKey)?.rule.audience !== null);
}

/** The decision for one rule, with each heading that the person saw for it. */
type Decision = { audience: Audience; sections: Set<string> };

/**
 * Stores the decisions of a person, all or none. Returns the number of rules. A rule must be in the
 * review list, or it must have a row from an earlier list.
 *
 * A new version can arrive while the page is open. So a decision approves only the heading that the
 * page sends back, and never the heading that the review list has now.
 */
export function decideAudiences(
  db: Database,
  now: Date,
  buildingId: number,
  { decisions }: AudienceDecisions,
): number {
  const rules = new Map<string, Decision>();
  for (const { ruleKey, audience, section } of decisions) {
    const rule = rules.get(ruleKey) ?? { audience, sections: new Set() };
    if (rule.audience !== audience) {
      // One rule can be in two changes of the list. The app must not select one of two answers.
      throw new AppError(400, "invalid_request", "One rule has two different audiences.", {
        details: { ruleKey },
      });
    }
    if (section !== undefined) rule.sections.add(section);
    rules.set(ruleKey, rule);
  }
  return inTransaction(db, () => {
    const review = readReviewRules(db, now, buildingId);
    for (const [ruleKey, { audience, sections }] of rules) {
      const shown = review.get(ruleKey);
      // The page sends the text that the API gave it for this side. The comparison ignores only the
      // order of the headings. A rule can have two headings in the list, so each of them is correct.
      // A rule that is not in the list can come from a call that already had success, and then its
      // heading has an approval.
      const known = shown?.sections ?? new Set(readApproved(db, { buildingId, ruleKey }));
      if (![...sections].every((section) => known.has(headingsKey(section)))) {
        const message = "The review list changed. Load it again and look at the new headings.";
        throw new AppError(409, RULE_UPDATE_ERRORS.reviewMoved, message, { details: { ruleKey } });
      }
      if (shown) addRule(db, buildingId, shown.rule);
      const { changes } = execute(
        db,
        // A second call with the same decision keeps the time of the first one.
        `UPDATE rule_audiences SET audience = :audience,
           decided_at = CASE WHEN audience IS :audience THEN decided_at ELSE :now END
         WHERE building_id = :buildingId AND rule_key = :ruleKey`,
        { buildingId, ruleKey, audience, now: now.toISOString() },
      );
      if (changes === 0) {
        const message = "The review list does not have this rule. Load the page again.";
        throw new AppError(400, "unknown_rule", message, { details: { ruleKey } });
      }
      const text = shown ? toRuleText(shown.rule).text : null;
      approveSections(db, now, { buildingId, ruleKey, text }, sections);
    }
    return rules.size;
  });
}

/**
 * The rules that the model must read: no audience and no suggestion yet. A rule that a person
 * decided needs no suggestion.
 */
export function listRulesWithoutSuggestion(
  db: Database,
  now: Date,
  buildingId: number,
): RuleText[] {
  return [...readReviewRules(db, now, buildingId).values()]
    .map(({ rule }) => rule)
    .filter((rule) => hasNoDecision(rule) && rule.suggestion === null)
    .map(toRuleText);
}

/**
 * Stores the suggestions of the model. The rules can change while the model works, so a rule that
 * is not in the review list has no effect. A suggestion after a decision also has no effect.
 */
export function saveSuggestions(
  db: Database,
  now: Date,
  buildingId: number,
  suggestions: readonly { ruleKey: string; audience: Audience; model: string }[],
): void {
  inTransaction(db, () => {
    const review = readReviewRules(db, now, buildingId);
    for (const { ruleKey, audience, model } of suggestions) {
      const rule = review.get(ruleKey)?.rule;
      if (!rule || !hasNoDecision(rule)) continue;
      addRule(db, buildingId, rule);
      execute(
        db,
        `UPDATE rule_audiences SET suggested_audience = :audience, suggested_model = :model,
           suggested_at = :now
         WHERE building_id = :buildingId AND rule_key = :ruleKey
           AND suggested_audience IS NULL`,
        { buildingId, ruleKey, audience, model, now: now.toISOString() },
      );
    }
  });
}

/** A rule with a new heading waits for the review, but it still has the earlier decision. */
const hasNoDecision = ({ audience, decidedBefore }: ReviewRule) =>
  audience === null && decidedBefore === null;

/** A rule of the review list with each heading that the list shows for it. */
type ShownRule = { rule: ReviewRule; sections: Set<string> };

const readReviewRules = (db: Database, now: Date, buildingId: number) =>
  collectRules(findRuleUpdates(db, now, buildingId).review);

/** Each rule of the review list one time, in the order of the list. */
function collectRules(review: readonly ReviewChange[]): Map<string, ShownRule> {
  const rules = new Map<string, ShownRule>();
  for (const change of review) {
    // The new text comes first, because the list has the order of the new version.
    for (const rule of [change.now, change.before]) {
      if (!rule) continue;
      const shown = rules.get(rule.ruleKey);
      shown?.sections.add(headingsKey(rule.section));
      if (!shown) rules.set(rule.ruleKey, { rule, sections: new Set([headingsKey(rule.section)]) });
      // The heading without an approval decides if the rule still needs a person.
      else if (rule.audience === null && shown.rule.audience !== null) shown.rule = rule;
    }
  }
  return rules;
}

type RuleKey = { buildingId: number; ruleKey: string };

/** Each heading of the rule that a person approved. */
function readApproved(db: Database, { buildingId, ruleKey }: RuleKey): string[] {
  const row = queryOne<{ approved: string }>(
    db,
    `SELECT approved_sections AS approved FROM rule_audiences
     WHERE building_id = :buildingId AND rule_key = :ruleKey`,
    { buildingId, ruleKey },
  );
  return row ? JSON.parse(row.approved) : [];
}

/**
 * Notes the headings that the person saw with the decision. It keeps the older ones, because two
 * bookings can have the same rule below two headings, and each of them needs its approval.
 */
function approveSections(
  db: Database,
  now: Date,
  rule: RuleKey & { text: string | null },
  sections: ReadonlySet<string>,
): void {
  const known = readApproved(db, rule);
  const added = [...sections].filter((section) => !known.includes(headingsKey(section)));
  if (added.length === 0) return;
  execute(
    db,
    `UPDATE rule_audiences SET approved_sections = :approved, section = :section,
       rule_text = coalesce(:text, rule_text), decided_at = :now
     WHERE building_id = :buildingId AND rule_key = :ruleKey`,
    {
      ...rule,
      approved: JSON.stringify([...new Set([...known, ...added.map(headingsKey)])]),
      section: added[0]!,
      now: now.toISOString(),
    },
  );
}

const toRuleText = ({ ruleKey, section, parts }: ReviewRule): RuleText => ({
  ruleKey,
  section,
  text: parts.map(({ text }) => text).join(""),
});

/** Adds the row of a rule without an audience. A row that is there does not change. */
function addRule(db: Database, buildingId: number, rule: ReviewRule): void {
  execute(
    db,
    `INSERT INTO rule_audiences (building_id, rule_key, rule_text, section)
     VALUES (:buildingId, :ruleKey, :text, :section)
     ON CONFLICT (building_id, rule_key) DO NOTHING`,
    { buildingId, ...toRuleText(rule) },
  );
}
