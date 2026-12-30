import { describe, expect, test } from "vitest";
import type { Section } from "../../src/domain/house-rules.ts";
import type { Question } from "../../src/domain/question.ts";
import { QUOTE_ERROR, verifyQuestion } from "../../src/generation/verify.ts";
import { fakeClient, type FakeReply } from "../support/fake-llm.ts";

const section: Section = {
  name: "Garden",
  order: 0,
  text: "- The garden closes at **9:00 PM**, except\n  on Fridays.\n- Bring no glass to the garden.",
};
const question: Pick<Question, "prompt" | "options" | "correctOptionIds"> = {
  prompt: "Which statements about the garden are true?",
  options: [
    { id: "a", text: "It closes at 9:00 PM, except on Fridays" },
    { id: "b", text: "It closes at 9:00 PM on each day" },
    { id: "c", text: "You can bring glass" },
    { id: "d", text: "It has a pool" },
  ],
  correctOptionIds: ["a"],
};
const CLOSES = "The garden closes at 9:00 PM, except on Fridays.";

/** The complete output, with the changes for some options. */
type Entry = { index: number; quotes: string[]; problem: string; correct: boolean };
const entries = (changes: Record<number, Partial<Entry>> = {}): Entry[] => [
  { index: 0, quotes: [CLOSES], problem: "", correct: true, ...changes[0] },
  { index: 1, quotes: [CLOSES], problem: "It omits Fridays.", correct: false, ...changes[1] },
  { index: 2, quotes: [], problem: "Glass is not allowed.", correct: false, ...changes[2] },
  { index: 3, quotes: [], problem: "", correct: false, ...changes[3] },
];
const output = (options: unknown) => JSON.stringify({ options });
const VALID = output(entries());

/** Asks one model or more. Each call gets the next reply. */
async function verify(replies: FakeReply[], models = ["test:a"]) {
  const rest = [...replies];
  const client = fakeClient(() => rest.shift() ?? new Error("No more replies"));
  const verdict = await verifyQuestion({ client, models, timeoutMs: 20 }, section, question);
  return { ...verdict, requests: client.requests };
}

describe("the output", () => {
  test("is a verdict, and the order of the options is free", async () => {
    expect(await verify([VALID])).toMatchObject({ status: "agrees" });
    expect(await verify([output(entries().toReversed())])).toMatchObject({ status: "agrees" });
  });

  const [first, second, third, fourth] = entries();
  const { problem: _, ...withoutProblem } = fourth!;
  test.each([
    ["an option is missing", output([first, second, third])],
    ["an index occurs two times", output([first, second, third, third])],
    ["an index does not exist", output([first, second, third, { ...fourth, index: 4 }])],
    ["there is one option too many", output([first, second, third, fourth, fourth])],
    ["an option has another key", output([first, second, third, { ...fourth, note: "" }])],
    ["an option lacks a key", output([first, second, third, withoutProblem])],
    ["the decision is a text", output([{ ...first, correct: "true" }, second, third, fourth])],
    ["the object has another key", VALID.replace(/}$/, ',"note":""}')],
    ["it is the old output", '{"supported":[0]}'],
  ])("is not valid if %s", async (_name, text) => {
    // The verifier fails closed after the repair request.
    expect(await verify([text, text])).toMatchObject({ status: "unavailable" });
  });
});

describe("the quote of a correct option", () => {
  test.each([
    ["the exact text with its marks", ["The garden closes at **9:00 PM**, except\n  on Fridays."]],
    ["another case and typography", ["the garden closes at 9:00 pm, except on fridays."]],
    ["two sentences that are not together", [CLOSES, "Bring no glass to the garden."]],
  ])("is valid with %s", async (_, quotes) => {
    const verdict = await verify([output(entries({ 0: { quotes } }))]);
    expect(verdict).toMatchObject({ status: "agrees", calls: [{ outcome: "ok" }] });
  });

  test.each([
    ["is not in the section", ["The garden closes at 9:00 PM on each day."], "not in the section"],
    ["is empty", [], "The list of quotes is empty"],
    ["has an empty text", [""], "too short"],
    ["proves nothing", ["9:00 PM"], "too short"],
    ["has a second text that is not in the section", [CLOSES, "It has a pool too."], "not in the"],
  ])("makes the output not valid if it %s", async (_, quotes, reason) => {
    const verdict = await verify([output(entries({ 0: { quotes } })), VALID]);
    expect(verdict.status).toBe("agrees");
    expect(verdict.calls.map(({ outcome }) => outcome)).toEqual(["invalid_output", "ok"]);
    expect(verdict.calls[0]!.error).toMatch(new RegExp(`^${QUOTE_ERROR}\\. Option 0: .*${reason}`));
    // The repair request names the problem.
    expect(verdict.requests[1]!.messages.at(-1)!.content).toContain(verdict.calls[0]!.error);
  });

  test("can come from the next model, and without one the question is rejected", async () => {
    const invented = output(entries({ 0: { quotes: ["The garden never closes at night."] } }));
    const two = await verify([invented, invented, VALID], ["test:a", "test:b"]);
    expect(two).toMatchObject({ status: "agrees", model: "test:b" });
    const one = await verify([invented, invented]);
    expect(one).toMatchObject({ status: "unavailable", model: null });
  });

  test("has a limit in the error", async () => {
    const quotes = [`The garden ${"never ".repeat(500)}closes`];
    const { calls } = await verify([output(entries({ 0: { quotes } })), VALID]);
    expect(calls[0]!.error!.length).toBeLessThan(300);
  });

  test("is checked only for a correct option", async () => {
    const quotes = ["This text is not in the section."];
    expect(await verify([output(entries({ 3: { quotes } }))])).toMatchObject({ status: "agrees" });
  });
});

describe("the reason", () => {
  test("has the evidence of the correct options if the verifier agrees", async () => {
    const { reason } = await verify([VALID]);
    expect(reason).toBe(
      `The verifier says that "It closes at 9:00 PM, except on Fridays" is correct: ${CLOSES}`,
    );
  });

  test("names each option with a different decision, and no other option", async () => {
    const verdict = await verify([
      output(
        entries({
          0: { correct: false, problem: "It adds\na limit" },
          2: { correct: true, quotes: ["Bring no glass to the garden."] },
        }),
      ),
    ]);
    expect(verdict.status).toBe("disagrees");
    expect(verdict.reason).toBe(
      'The verifier says that "It closes at 9:00 PM, except on Fridays" is not correct: It adds a limit. ' +
        'The verifier says that "You can bring glass" is correct: Bring no glass to the garden.',
    );
  });

  test.each([
    ["the quote", { problem: "" }, CLOSES],
    ["no reason", { problem: "", quotes: [] }, "No reason."],
  ])("has %s if the model wrote no problem", async (_, change, evidence) => {
    const { reason } = await verify([output(entries({ 0: { correct: false, ...change } }))]);
    expect(reason.endsWith(`is not correct: ${evidence}`)).toBe(true);
  });

  test("has a limit", async () => {
    const problem = "very long ".repeat(1000);
    const { reason } = await verify([output(entries({ 0: { correct: false, problem } }))]);
    expect(reason.length).toBeLessThan(400);
  });
});
