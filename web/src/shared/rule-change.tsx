import type { RuleChange, RuleSide, TextPart } from "../../../src/rule-updates/contract.ts";

export const changeKey = ({ before, now }: RuleChange): string =>
  `${before?.section}/${before?.ruleKey}/${now?.section}/${now?.ruleKey}`;

/**
 * One changed rule, for the guest and for the front desk. A label says which text is the old one, so
 * the meaning does not depend on the style of the words.
 */
export function RuleChangeText({ change: { before, now } }: { change: RuleChange }) {
  const main = (now ?? before)!;
  return (
    <div className="change">
      <p className="section-name">{main.section}</p>
      <p className={now ? "change-now" : "change-gone"}>
        {!before && <span className="change-label">New rule: </span>}
        {!now && <span className="change-label">No longer a rule: </span>}
        <Parts parts={main.parts} mark={now ? "strong" : "del"} />
      </p>
      {before && now && (
        <p className="change-before">
          <span>Before: </span>
          <Parts parts={before.parts} mark="del" />
        </p>
      )}
      {/* It comes last, so the new text and the old text stay next to each other. */}
      <Context side={main} label={before && now ? "In full now: " : "In full: "} />
    </div>
  );
}

/** A short sentence such as "The second ends the stay." needs its paragraph. */
function Context({ side: { context, parts }, label }: { side: RuleSide; label: string }) {
  if (context === null || context === parts.map(({ text }) => text).join("")) return null;
  return (
    <p className="change-context">
      <span>{label}</span>
      {context}
    </p>
  );
}

function Parts({ parts, mark: Mark }: { parts: TextPart[]; mark: "strong" | "del" }) {
  return parts.map(({ text, changed }, index) =>
    // The parts of one text never change their order.
    // oxlint-disable-next-line react/no-array-index-key
    changed ? <Mark key={index}>{text}</Mark> : <span key={index}>{text}</span>,
  );
}
