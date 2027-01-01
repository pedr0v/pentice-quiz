import { type Database, execute, inTransaction, queryAll, queryOne } from "../db/database.ts";
import { AppError } from "../errors.ts";
import type {
  Audience,
  AudienceDecisions,
  DecidedRule,
  ReviewChange,
  ReviewRule,
} from "./contract.ts";
import { findRuleUpdates } from "./previews.ts";

type RuleText = { ruleKey: string; section: string; text: string };

/**
 * The rules with an audience, the newest decision first. A rule that waits for the review below a new
 * heading is not in this list, because a decision here would approve a heading that nobody saw.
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

/**
 * Stores the decisions of a person, all or none. Returns the number of rules. A rule must be in the
 * review list, or it must have a row from an earlier list.
 */
export function decideAudiences(
  db: Database,
  now: Date,
  buildingId: number,
  { decisions }: AudienceDecisions,
): number {
  const audiences = new Map<string, Audience>();
  for (const { ruleKey, audience } of decisions) {
    if ((audiences.get(ruleKey) ?? audience) !== audience) {
      // One rule can be in two changes of the list. The app must not select one of two answers.
      throw new AppError(400, "invalid_request", "One rule has two different audiences.", {
        details: { ruleKey },
      });
    }
    audiences.set(ruleKey, audience);
  }
  return inTransaction(db, () => {
    const review = readReviewRules(db, now, buildingId);
    for (const [ruleKey, audience] of audiences) {
      const shown = review.get(ruleKey);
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
      if (shown) approveSections(db, now, buildingId, shown);
    }
    return audiences.size;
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
    .filter(({ audience, suggestion }) => audience === null && suggestion === null)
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
      if (!rule || rule.audience !== null) continue;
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
      shown?.sections.add(rule.section);
      if (!shown) rules.set(rule.ruleKey, { rule, sections: new Set([rule.section]) });
      // The heading without an approval decides if the rule still needs a person.
      else if (rule.audience === null && shown.rule.audience !== null) shown.rule = rule;
    }
  }
  return rules;
}

/**
 * Notes the headings that the person saw with the decision. It keeps the older ones, because two
 * bookings can have the same rule below two headings, and each of them needs its approval.
 */
function approveSections(
  db: Database,
  now: Date,
  buildingId: number,
  { rule, sections }: ShownRule,
): void {
  const { ruleKey, section, text } = toRuleText(rule);
  const key = { buildingId, ruleKey };
  const { approved } = queryOne<{ approved: string }>(
    db,
    `SELECT approved_sections AS approved FROM rule_audiences
     WHERE building_id = :buildingId AND rule_key = :ruleKey`,
    key,
  )!;
  const known: string[] = JSON.parse(approved);
  const added = [...sections].filter((name) => !known.includes(name));
  if (added.length === 0) return;
  execute(
    db,
    `UPDATE rule_audiences SET approved_sections = :approved, section = :section, rule_text = :text,
       decided_at = :now
     WHERE building_id = :buildingId AND rule_key = :ruleKey`,
    {
      ...key,
      approved: JSON.stringify([...known, ...added]),
      section,
      text,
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
