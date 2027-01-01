import { monthAndDay } from "../domain/calendar.ts";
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

/** The text that a person sends to the guest. It only copies rules: no model writes it. */
export function updateText(buildingName: string, { since, changes }: RuleChangesView): string {
  const start = `${SINCE[since.channel]} ${monthAndDay(since.date)}`;
  return [
    `${buildingName}: the house rules changed ${start}.`,
    ...changes.map(changeText),
    "Your link shows the current house rules.",
  ].join("\n\n");
}

const sideText = ({ parts }: RuleSide) => parts.map(({ text }) => text).join("");

function changeText({ before, now }: RuleChange): string {
  if (!now) return `${before!.section}\nNo longer a rule: ${sideText(before!)}`;
  if (!before) return `${now.section}\nNew rule: ${sideText(now)}`;
  return `${now.section}\nNow: ${sideText(now)}\nBefore: ${sideText(before)}`;
}
