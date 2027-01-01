import { expect, test } from "vitest";
import type { LlmRequest } from "../../src/llm/client.ts";
import { fakeClient, type FakeReply, lastMessage } from "../support/fake-llm.ts";
import { replaced, ruleUpdatesApp, sideText } from "../support/rule-updates.ts";

const PRICE = "$18 per night";
const QUIET = "**10:00 PM to 8:00 AM** every day";

const isAudienceRequest = ({ messages }: LlmRequest) =>
  messages[0]!.content.startsWith("You sort the house rules");

/** Labels a rule with the word "spot" as `car`, and each other rule as `everyone`. */
function readRules(request: LlmRequest): string {
  const lines = [...lastMessage(request).matchAll(/^(\d+): heading .*, text (".*")$/gm)];
  const audiences = lines.map(([, rule, text]) => ({
    rule: Number(rule),
    audience: /\bspot\b/.test(JSON.parse(text!) as string) ? "car" : "everyone",
  }));
  return JSON.stringify({ audiences });
}

/** The app with a model that answers only the audience requests. The seed bank gives the quiz. */
async function setup(answer: (request: LlmRequest) => FakeReply = readRules) {
  const client = fakeClient((request) =>
    isAudienceRequest(request) ? answer(request) : new Error("This test has no generator."),
  );
  const app = await ruleUpdatesApp("harbor-lofts", undefined, client);
  const audienceRequests = () => client.requests.filter(isAudienceRequest);
  const jobs = () => app.jobs("suggest_audiences").map(({ status }) => status);
  /** Each rule of the review list with its suggestion. */
  const suggestions = async () =>
    (await app.updates()).review
      .flatMap(({ before, now }) => [before, now])
      .filter((rule) => rule !== null)
      .map((rule) => [sideText(rule), rule.suggestion, rule.audience]);
  const newPrice = replaced(app.original, PRICE, "$22 per night");
  return { ...app, audienceRequests, jobs, suggestions, newPrice };
}

test("a new version with a booking gives one job, and the desk shows the suggestions", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  expect(app.jobs()).toEqual(["queued"]);

  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  expect(app.audienceRequests()).toHaveLength(1);
  expect(await app.suggestions()).toEqual([
    [expect.stringContaining("$18"), "car", null],
    [expect.stringContaining("$22"), "car", null],
  ]);
  // A suggestion decides nothing: no guest has a preview.
  expect(await app.pending()).toEqual([]);
});

test("a version without a booking that gets the change makes no job and no call", async () => {
  const app = await setup();
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual([]);
  expect(app.audienceRequests()).toHaveLength(0);
});

test("without an API key there is no job", async () => {
  const app = await ruleUpdatesApp();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(replaced(app.original, PRICE, "$22 per night"));
  expect(app.jobs("suggest_audiences")).toEqual([]);
});

test("the job does not read a rule that a person decided", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publishReviewed(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  expect(app.audienceRequests()).toHaveLength(0);
  expect(await app.pending()).toEqual(["CAR"]);
});

test("the same rule text in a later version makes no second call", async () => {
  const app = await setup();
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.audienceRequests()).toHaveLength(1);

  // The second version keeps the new price and changes the quiet hours.
  await app.publish(replaced(app.newPrice, QUIET, "**9:00 PM to 8:00 AM** every day"));
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded", "succeeded"]);
  const [, second] = app.audienceRequests();
  expect(lastMessage(second!)).toContain("9:00 PM");
  expect(lastMessage(second!)).toContain("10:00 PM");
  expect(lastMessage(second!)).not.toContain("$22");
});

test("a model failure leaves the review list complete, and the job waits for its retry", async () => {
  const app = await setup(() => new Error("The provider is down."));
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["queued"]);
  expect(await app.suggestions()).toEqual([
    [expect.stringContaining("$18"), null, null],
    [expect.stringContaining("$22"), null, null],
  ]);
  // A person decides without a suggestion, and the update is ready.
  await app.decideAll();
  expect(await app.pending()).toEqual(["CAR"]);
});

test("the hourly refresh adds no second job for a version in a day, and a person can", async () => {
  const app = await setup(() => new Error("The provider is down."));
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  const publishedAt = app.clock.now.getTime();
  // The waits between the five attempts are 30 s, 2 min, 8 min and 32 min.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await app.runDueJobs();
    app.wait(35);
  }
  expect(app.jobs()).toEqual(["failed"]);
  // The next hourly refresh finds the failed job of this version.
  app.wait(30);
  await app.runDueJobs();
  // The hourly refresh read the same version two times or more in this time.
  const { buildings } = (await app.ops("GET", "/api/buildings")).body;
  const hoursAfterPublish = (Date.parse(buildings[0].lastCheckedAt) - publishedAt) / 3_600_000;
  expect(hoursAfterPublish).toBeGreaterThan(3);
  expect(app.jobs()).toEqual(["failed"]);

  expect((await app.ops("POST", `${app.path}/refresh`)).status).toBe(200);
  expect(app.jobs()).toEqual(["queued", "failed"]);
});

test("a model that leaves out a rule gives a retry, and the retry reads only that rule", async () => {
  let calls = 0;
  const app = await setup((request) => {
    calls += 1;
    const { audiences } = JSON.parse(readRules(request)) as { audiences: unknown[] };
    // The first answer has one rule only. Such an answer is valid, so it gets no repair request.
    return JSON.stringify({ audiences: calls === 1 ? audiences.slice(0, 1) : audiences });
  });
  const given = async () => (await app.suggestions()).map(([, suggestion]) => suggestion);
  await app.book("CAR", { hasCar: "yes" });
  await app.publish(app.newPrice);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["queued"]);
  expect((await given()).toSorted()).toEqual(["car", null]);

  app.wait(5);
  await app.runDueJobs();
  expect(app.jobs()).toEqual(["succeeded"]);
  expect(await given()).toEqual(["car", "car"]);
  expect(app.audienceRequests()).toHaveLength(2);
  expect(lastMessage(app.audienceRequests()[1]!).match(/^\d+: heading/gm)).toHaveLength(1);
});
