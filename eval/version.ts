import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { generatorMessages, verifierMessages } from "../src/generation/prompts.ts";

/** The commit of the code that the eval measures. */
export function currentCommit(): string {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  try {
    const commit = git("rev-parse", "--short", "HEAD");
    // A local change can change the result, so the name must show it.
    // The result files of the eval do not change the measured code.
    const changes = git("status", "--porcelain", "--", ":/", ":(top,exclude)eval/results");
    return changes === "" ? commit : `${commit}-dirty`;
  } catch {
    return "unknown";
  }
}

/** Two runs with the same hash used the same prompt text. */
export function promptHash(): string {
  const passage = { section: "Section", text: "Text.", avoid: ["Prompt?"] };
  const messages = [
    ...generatorMessages({ passages: [passage], questionsPerPassage: 2 }),
    ...verifierMessages({ name: "Name", text: "Text." }, "Prompt?", ["A", "B", "C", "D"]),
  ];
  // The tags around the data are random in each call.
  const text = JSON.stringify(messages).replace(/(section|question)-[0-9a-f]{8}/g, "$1");
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}
