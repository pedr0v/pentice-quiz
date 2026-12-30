import type { Candidate } from "../../src/domain/candidate.ts";
import type { Llm } from "../../src/generation/generate.ts";
import type { LlmClient, LlmRequest } from "../../src/llm/client.ts";

/** A string is the output, an Error is an HTTP failure, and "hang" waits for the timeout. */
export type FakeReply = string | Error | { hang: true };

export const HANG: FakeReply = { hang: true };

/** `delays` holds the delay of each `waitForTurn` call. The fake never waits. */
export type FakeLlm = LlmClient & { requests: LlmRequest[]; delays: number[] };

export function fakeClient(reply: (request: LlmRequest) => FakeReply): FakeLlm {
  const requests: LlmRequest[] = [];
  const delays: number[] = [];
  return {
    requests,
    delays,
    async waitForTurn(_, delayMs = 0) {
      delays.push(delayMs);
    },
    async complete(request) {
      requests.push(request);
      const result = reply(request);
      if (result instanceof Error) throw result;
      if (typeof result === "string") {
        return { text: result, promptTokens: 100, completionTokens: 20 };
      }
      return new Promise((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      });
    },
  };
}

export const isVerifierRequest = ({ messages }: LlmRequest) =>
  messages[0]!.content.startsWith("You check a quiz question");

export const lastMessage = ({ messages }: LlmRequest) => messages.at(-1)!.content;

/** True if the verifier request has this prompt and these options. */
export const isAbout = (request: LlmRequest, { prompt, options }: Candidate) =>
  [`: ${prompt}\n`, ...options].every((text) => lastMessage(request).includes(text));

/** True if the generation request contains the section. */
export const asksFor = (request: LlmRequest, section: string) =>
  lastMessage(request).includes(` name="${section}">`);

/** The output of a verifier that finds these options correct. Each of them has the quotes. */
export const verdictOf = (correct: readonly number[], quotes: readonly string[] = []) =>
  JSON.stringify({
    options: [0, 1, 2, 3].map((index) => {
      const isCorrect = correct.includes(index);
      const problem = isCorrect ? "" : "The section does not state it.";
      return { index, quotes: isCorrect ? quotes : [], problem, correct: isCorrect };
    }),
  });

export const REJECT_ALL = verdictOf([]);

/** Answers like a correct verifier for the given questions. */
export function honestVerdict(request: LlmRequest, questions: readonly Candidate[]): string {
  const [, prompt] = /\nQuestion: (.*)\nOptions:/.exec(lastMessage(request))!;
  const options = [...lastMessage(request).matchAll(/^\d: (.*)$/gm)].map(([, text]) => text!);
  // Two buildings can have a question with the same prompt.
  const question = questions.find(
    (candidate) =>
      candidate.prompt === prompt && candidate.options.every((text) => options.includes(text)),
  )!;
  const correct = question.correct.map((index) => options.indexOf(question.options[index]!));
  return verdictOf(correct, question.quotes);
}

/** Writes the given questions of each requested section, and verifies them correctly. */
export function honestClient(questions: readonly Candidate[]): FakeLlm {
  return fakeClient((request) => {
    if (isVerifierRequest(request)) return honestVerdict(request, questions);
    const requested = questions.filter(({ section }) => asksFor(request, section));
    return JSON.stringify({ questions: requested });
  });
}

export function llmWith(client: LlmClient, overrides: Partial<Llm> = {}): Llm {
  return {
    client,
    generatorModels: ["test:model-a", "test:model-b"],
    verifierModels: ["test:model-b", "test:model-a"],
    timeoutMs: 20,
    verifierTimeoutMs: 20,
    ...overrides,
  };
}
