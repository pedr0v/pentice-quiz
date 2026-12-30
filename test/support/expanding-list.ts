import { runDeterministicGates } from "../../src/domain/gates.ts";
import { findLimitProblem } from "../../src/domain/passages.ts";
import { toQuestion } from "../../src/domain/question.ts";
import { cpuMs } from "./cpu-time.ts";

/*
 * NFKC makes 18 characters from one U+FDFA, and a quote over many bullets repeats the introduction
 * for each bullet. The test runs this file in a process with a small heap, because a process
 * without memory stops and cannot fail a test.
 */
const start = cpuMs();
const allBullets = "a ".repeat(499).trim();

/** Sends 12 questions about a list through the gates. Each one has 3 quotes over 300 bullets. */
function check(introduction: string) {
  const text = `${introduction}:\n${"- a\n".repeat(499)}`;
  const sections = [{ name: "Rules", order: 0, text }];
  const candidate = {
    section: "Rules",
    prompt: "What is the rule about the balcony?",
    options: ["right", "wrong x", "wrong y", "wrong z"],
    correct: [0],
    quotes: [0, 2, 4].map((from) => allBullets.slice(from, from + 599)),
  };
  // The app keeps the accepted questions of a batch until the end of the batch.
  const results = Array.from({ length: 12 }, () => {
    const result = runDeterministicGates(candidate, sections);
    return result.ok ? toQuestion(result.candidate, result.section, Math.random) : result;
  });
  return {
    problem: findLimitProblem({ title: "Oak House", sections }),
    reasons: [...new Set(results.map((item) => ("reason" in item ? item.reason : "none")))].map(
      (reason) => reason.slice(0, 56),
    ),
  };
}

console.log(
  JSON.stringify({
    // The document of the review. The gate must also hold without the limit of the document.
    review: check("\uFDFA".repeat(999)),
    // The longest introduction that a document can have.
    atLimit: check("\uFDFA".repeat(110)),
    milliseconds: Math.round(cpuMs() - start),
    megabytes: Math.round(process.resourceUsage().maxRSS / 1024),
  }),
);
