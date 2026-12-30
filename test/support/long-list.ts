import { runDeterministicGates } from "../../src/domain/gates.ts";
import { GENERATION_STRATEGIES } from "../../src/generation/strategies.ts";
import { cpuMs } from "./cpu-time.ts";

/*
 * A document of 200 KB: an introduction of 100 KB and 16,000 bullets. The test runs this file in
 * a process with a small heap, because a process without memory stops and cannot fail a test.
 */
const introduction = `The fee is $5 for ${"each rule and ".repeat(7300)}these things:`;
const text = `${introduction}\n\n${"- a b\n".repeat(16_000)}`;
const sections = [{ name: "Rules", order: 0, text }];
const candidate = {
  section: "Rules",
  prompt: "Which of these things has a fee?",
  options: ["a b", "c d", "e f", "g h"],
  correct: [0],
  quotes: ["This quote is not in the rules"],
};

const missing = runDeterministicGates(candidate, sections);
const found = runDeterministicGates({ ...candidate, quotes: ["these things: a b"] }, sections);
const batches = GENERATION_STRATEGIES.by_risk({
  rules: { title: "Long", sections },
  bank: [],
  missed: [],
});
console.log(
  JSON.stringify({
    kilobytes: Math.round(text.length / 1024),
    missing: missing.ok || missing.gate,
    tooLong: found.ok || found.gate,
    targets: batches.flatMap(({ passages }) => passages).length,
    milliseconds: Math.round(cpuMs()),
  }),
);
