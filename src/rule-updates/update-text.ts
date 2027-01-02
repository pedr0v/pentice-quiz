import { monthAndDay } from "../domain/calendar.ts";
import { toPlainLine } from "../domain/rule-changes.ts";
import type { DeliveryChannel, RuleChange, RuleChangesView, RuleSide } from "./contract.ts";

/**
 * The start of the comparison. It names an event that the app recorded. It never says that the guest
 * read the rules or got a message, because the app cannot know it.
 */
const SINCE: Record<DeliveryChannel, string> = {
  message: "since your link was created on",
  update: "since our update on",
  page: "since you last checked on",
  migration: "since",
};

/**
 * The text that a person sends to the guest. It only copies rules: no model writes it. Each value has
 * one line, so the source of the house rules cannot add a line. The rules and the headings are
 * already plain lines. Without an active link, the guest cannot open the rules, so the text does not
 * name the link.
 */
export function updateText(
  buildingName: string,
  { since, changes }: RuleChangesView,
  hasActiveLink: boolean,
): string {
  const start = `${SINCE[since.channel]} ${monthAndDay(since.date)}`;
  return [
    `${toPlainLine(buildingName)}: the house rules changed ${start}.`,
    ...changes.map(changeText),
    ...(hasActiveLink ? ["Your link shows the current house rules."] : []),
  ].join("\n\n");
}

const sideText = ({ parts }: RuleSide) => parts.map(({ text }) => text).join("");

function changeText({ before, now }: RuleChange): string {
  if (!now) return `${before!.section}\nNo longer a rule: ${sideText(before!)}`;
  if (!before) return `${now.section}\nNew rule: ${sideText(now)}`;
  return `${now.section}\nNow: ${sideText(now)}\nBefore: ${sideText(before)}`;
}
