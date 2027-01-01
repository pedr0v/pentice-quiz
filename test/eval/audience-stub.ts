import { audienceSet } from "../../eval/audience-experiment.ts";

/*
 * `node --import` loads this file after the provider stub, so a child process calls no real model. It
 * answers a request for audiences with the labeled set. "simple/model" answers "everyone" for each rule.
 * Each other request goes to the provider stub.
 */
const providerStub = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  const { model, messages } = JSON.parse(String(init?.body));
  const isForAudiences = messages[0].content.startsWith("You sort the house rules");
  if (!isForAudiences || model === "dead/model") return providerStub(url, init);
  const lines: string[] = messages[1].content.split("\n").slice(1, -1);
  const audiences = lines.map((line, rule) => {
    const { audience } = audienceSet.find(({ text }) => line.endsWith(JSON.stringify(text)))!;
    return { rule, audience: model === "simple/model" ? "everyone" : audience };
  });
  return Response.json({
    choices: [{ message: { content: JSON.stringify({ audiences }) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  });
};
