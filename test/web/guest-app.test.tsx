// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { correctOptions, wrongOption } from "../support/fixtures.ts";
import { connectBrowser, lostConnection, resetBrowserAfterEach } from "./browser.ts";
import { startSource } from "../support/source-server.ts";
import { testApp } from "../support/test-app.ts";
import { GuestApp } from "../../web/src/guest/guest-app.tsx";
import { readInviteToken } from "../../web/src/guest/token.ts";
import * as media from "../../web/src/guest/use-media.ts";

resetBrowserAfterEach();
beforeEach(() => {
  window.scrollTo = vi.fn<typeof window.scrollTo>();
  Element.prototype.scrollIntoView = vi.fn<Element["scrollIntoView"]>();
  mediaLists.clear();
  window.matchMedia = (query) => {
    const list = Object.assign(new EventTarget(), { matches: matchesWindow(query) });
    mediaLists.add(list);
    return list as unknown as MediaQueryList;
  };
  setWindow({ width: 390 });
});

type Window = { width: number; hover?: "hover" | "none"; pointer?: "fine" | "coarse" };
let currentWindow: Required<Window>;
const mediaLists = new Set<EventTarget>();

/** Evaluates each part of a media query. An unknown part is an error, so no part has no effect. */
function matchesWindow(query: string): boolean {
  return query.split(" and ").every((part) => {
    const [, name, value] = /^\(([a-z-]+): ([a-z0-9]+)\)$/.exec(part)!;
    if (name === "min-width") return currentWindow.width >= Number(/^(\d+)px$/.exec(value!)![1]);
    if (name === "hover" || name === "pointer") return currentWindow[name] === value;
    throw new Error(`Unknown media feature: ${part}`);
  });
}

/** Sets the window that the media queries see, and tells an open page. jsdom has no layout. */
function setWindow({ width, hover = "none", pointer = "coarse" }: Window): void {
  currentWindow = { width, hover, pointer };
  act(() => {
    for (const list of mediaLists) list.dispatchEvent(new Event("change"));
  });
}

const DESKTOP = { width: 1280, hover: "hover", pointer: "fine" } as const;

async function setup(env?: Record<string, string>) {
  const app = testApp({ env });
  const { slug, source } = await app.registerAnnex("harbor-lofts");
  const token = await app.invite(slug, "HL-48213");
  const browser = connectBrowser(app);

  /** Opens the link, or opens it again as a reload does. */
  function open(link = `/q#${token}`) {
    window.history.replaceState(null, "", link);
    return render(<GuestApp token={readInviteToken()} />);
  }
  const currentAttempt = async () => {
    const { body } = await app.call("GET", "/api/invite", token);
    return (await app.call("GET", `/api/attempts/${body.currentAttempt.id}`, token)).body;
  };
  return { ...app, slug, source, token, browser, open, currentAttempt };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const heading = (name: string | RegExp) => screen.findByRole("heading", { level: 1, name });
const options = () => [...screen.getByRole("group").querySelectorAll("input")];

async function answer(number: number, next: RegExp = /Next question|Review my answers/) {
  await screen.findByRole("img", { name: `Question ${number} of 6` });
  fireEvent.click(options()[0]!);
  click(next);
}

async function startAndAnswerAll() {
  await heading(/Six questions/);
  click("Start the quiz");
  for (let number = 1; number <= 6; number += 1) await answer(number);
  await heading("Check your answers.");
  // The question and review screens have no Pentice header.
  expect(screen.queryByRole("img", { name: "Pentice" })).toBeNull();
}

describe("the first screen for each state of the invite", () => {
  test("no attempt gives the start screen", async () => {
    const { open, browser } = await setup();
    open();
    const title = await heading("Six questions before you arrive.");
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(screen.getByText("HL-48213")).toBeTruthy();
    const header = within(screen.getByRole("banner"));
    expect(header.getByRole("img", { name: "Pentice" })).toBeTruthy();
    expect(header.getByText("Harbor Lofts")).toBeTruthy();
    expect(
      screen.getByText(/^Harbor Lofts has house rules to know before you arrive\./),
    ).toBeTruthy();
    expect(browser.count("POST", /./)).toBe(0);
  });

  test("an attempt in progress gives the first question without an answer", async () => {
    const { open, call, token } = await setup();
    const { body } = await call("POST", "/api/attempts", token);
    for (const position of [0, 2]) {
      await call("PUT", `/api/attempts/${body.id}/answers/${position}`, token, {
        optionIds: ["a"],
      });
    }
    open();
    expect(await heading(body.questions[1].prompt)).toBeTruthy();
  });

  test("an attempt with all answers gives the review", async () => {
    const { open, call, answerAll, token } = await setup();
    await answerAll(token, (await call("POST", "/api/attempts", token)).body);
    open();
    expect(await heading("Check your answers.")).toBeTruthy();
  });

  test("a submitted attempt gives the result", async () => {
    const { open, completeQuiz, token } = await setup();
    await completeQuiz(token, [5]);
    open();
    expect(await heading("You passed.")).toBeTruthy();
    expect(screen.getByText("79%")).toBeTruthy();
    expect(screen.getByText("One rule to read again")).toBeTruthy();
    expect(screen.getByText("Five rules you know")).toBeTruthy();
    expect(screen.getByText(/You have two more tries/)).toBeTruthy();
  });

  test.each([
    ["invite_expired", "This link has expired."],
    ["invite_revoked", "This link is turned off."],
    ["invalid_invite", "This link does not work."],
  ])("%s gives a page that says what to do", async (code, title) => {
    const { open, wait, ops, slug } = await setup();
    if (code === "invite_expired") wait(60 * 24 * 365);
    if (code === "invite_revoked") {
      const { body } = await ops("GET", `/api/buildings/${slug}/invites`);
      await ops("POST", `/api/invites/${body.invites[0].id}/revoke`);
    }
    open(code === "invalid_invite" ? "/q#no-such-token" : undefined);
    expect(await heading(title)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("no token in the link sends no request", async () => {
    const { open, browser } = await setup();
    open("/q");
    expect(await heading("This link does not work.")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Pentice" })).toBeTruthy();
    expect(browser.requests).toEqual([]);
  });

  test("a building with no questions gives a page with a retry action", async () => {
    const app = testApp();
    const source = await startSource("# Oak House\n\n## Pool\n\nThe pool is closed.");
    const slug = (await app.register(source.url)).body.slug;
    const token = await app.invite(slug);
    connectBrowser(app);
    render(<GuestApp token={token} />);
    expect(await heading("The quiz is not ready yet.")).toBeTruthy();
    // No seed bank and no API key: nobody prepares questions, and a minute changes nothing.
    expect(document.body.textContent).not.toMatch(/preparing|minute/);
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  test("a lost connection gives a page, and the retry opens the quiz", async () => {
    const { open, browser } = await setup();
    browser.fail = lostConnection;
    open();
    expect(await heading("We cannot reach the quiz.")).toBeTruthy();
    browser.fail = null;
    click("Try again");
    expect(await heading(/Six questions/)).toBeTruthy();
  });

  test("an HTML error page of a proxy gives a plain message", async () => {
    const { open, browser } = await setup();
    browser.fail = () => new Response("<h1>502</h1>", { status: 502 });
    open();
    expect(await heading("Something went wrong.")).toBeTruthy();
  });
});

describe("the answers", () => {
  test("the button saves the answer before the next question opens", async () => {
    const { open, currentAttempt, browser } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await answer(1);
    await screen.findByRole("img", { name: "Question 2 of 6" });
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H1"));
    const { questions } = await currentAttempt();
    expect(questions[0].selectedOptionIds).toEqual(["a"]);
    expect(questions[1].selectedOptionIds).toBeNull();
    expect(browser.count("PUT", /answers\/0$/)).toBe(1);
  });

  test("a reload continues at the same question with the saved answers", async () => {
    const { open, currentAttempt } = await setup();
    const page = open();
    await heading(/Six questions/);
    click("Start the quiz");
    await answer(1);
    await answer(2);
    await screen.findByRole("img", { name: "Question 3 of 6" });
    page.unmount();

    // The guest opens /q again in the same tab. The token comes from the session storage.
    open("/q");
    await heading((await currentAttempt()).questions[2].prompt);
    click("Previous question");
    await screen.findByRole("img", { name: "Question 2 of 6" });
    expect(options()[0]!.checked).toBe(true);
  });

  test("the button asks for an answer if the guest selected none", async () => {
    const { open, browser } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    click("Next question");
    expect(screen.getByRole("alert").textContent).toBe("Choose an answer to continue.");
    expect(browser.count("PUT", /./)).toBe(0);
  });

  test.each([
    ["a lost connection", lostConnection],
    ["an error of the server", () => new Response("{}", { status: 500 })],
  ])("%s keeps the question, the selection and a retry", async (_, fail) => {
    const { open, browser, currentAttempt } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    browser.fail = fail;
    await answer(1);
    const alert = await screen.findByText(/Your answer is not saved/);
    expect(alert).toBeTruthy();
    expect(options()[0]!.checked).toBe(true);

    browser.fail = null;
    click("Try again");
    await screen.findByRole("img", { name: "Question 2 of 6" });
    expect((await currentAttempt()).questions[0].selectedOptionIds).toEqual(["a"]);
  });

  test("an attempt that expired during the quiz says so and can start again", async () => {
    const { open, wait } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    wait(60 * 73);
    await answer(1);
    await heading("Your quiz ran out of time.");
    click("Start again");
    expect(await heading(/Six questions/)).toBeTruthy();
  });

  test("the guest changes an answer in the review and returns to the review", async () => {
    const { open, currentAttempt } = await setup();
    open();
    await startAndAnswerAll();
    click("Change answer 4");
    await screen.findByRole("img", { name: "Question 4 of 6" });
    const question = (await currentAttempt()).questions[3];
    if (question.multiple) fireEvent.click(options()[0]!);
    fireEvent.click(options()[1]!);
    click("Review my answers");
    await heading("Check your answers.");
    expect((await currentAttempt()).questions[3].selectedOptionIds).toEqual(["b"]);
  });
});

describe("a question that the front desk retires during the quiz", () => {
  const retire = async ({ ops, slug }: Awaited<ReturnType<typeof setup>>, prompts: string[]) => {
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    for (const { id, prompt } of body.questions) {
      if (!prompts.includes(prompt)) continue;
      const reason = "Two options are true";
      expect((await ops("POST", `/api/questions/${id}/retire`, { reason })).status).toBe(200);
    }
  };

  test("needs no answer, and the result shows it as removed without its answer", async () => {
    const app = await setup();
    const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
    await app.answerAll(app.token, attempt, [2]);
    const removed = attempt.questions[2];
    const page = app.open();
    await heading("Check your answers.");
    page.unmount();

    await retire(app, [removed.prompt]);
    app.open();
    await heading("Check your answers.");
    expect(screen.getByText("5 of 5 answered")).toBeTruthy();
    const row = screen.getByText(removed.prompt).closest("li")!;
    expect(row.textContent).toContain("We removed this one. It does not count.");
    expect(within(row).queryByRole("button")).toBeNull();

    click("Send my answers");
    expect(await screen.findByText("100%")).toBeTruthy();
    expect(screen.getByText("One question we removed")).toBeTruthy();
    expect(screen.getByText(/We found a problem with this question/)).toBeTruthy();
    expect(screen.getByText(removed.prompt)).toBeTruthy();
    expect(screen.getByText("Five rules you know")).toBeTruthy();
    expect(screen.queryByText("The right answer")).toBeNull();
  });

  describe.each([
    ["first", 0, 2],
    ["middle", 2, 2], // Question 2 and question 4 are equally near, so the earlier one opens.
    ["last", 5, 5],
  ])("never opens as the %s question", (_, position, nearest) => {
    const image = (number: number) => screen.findByRole("img", { name: `Question ${number} of 6` });

    /** Opens the review of a quiz with all answers, after the removal of one question. */
    async function openReview() {
      const app = await setup();
      const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
      await app.answerAll(app.token, attempt);
      await retire(app, [attempt.questions[position].prompt]);
      app.open();
      await heading("Check your answers.");
      return attempt;
    }

    test("from the review", async () => {
      await openReview();
      const last = position === 5 ? 5 : 6;
      click(`Back to question ${last}`);
      await image(last);
      expect(screen.queryByRole("button", { name: `Change answer ${position + 1}` })).toBeNull();
    });

    test("from the browser history", async () => {
      const { questions } = await openReview();
      const view = { name: "question", position, fromReview: true };
      fireEvent.popState(window, { state: { view, depth: 1 } });
      await image(nearest);
      expect(screen.queryByText(questions[position].prompt)).toBeNull();
      click("Review my answers");
      await heading("Check your answers.");
    });

    test("after a reload", async () => {
      const app = await setup();
      const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
      // The guest did not answer the question that the front desk removes.
      for (const question of attempt.questions) {
        if (question.position === position) continue;
        const path = `/api/attempts/${attempt.id}/answers/${question.position}`;
        await app.call("PUT", path, app.token, { optionIds: ["a"] });
      }
      await retire(app, [attempt.questions[position].prompt]);
      app.open();
      await heading("Check your answers.");
      expect(screen.getByRole("button", { name: "Send my answers" })).toBeTruthy();
    });
  });

  test("leaves the review and the start if it was the only one", async () => {
    const app = await setup();
    const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
    await retire(
      app,
      attempt.questions.map(({ prompt }: { prompt: string }) => prompt),
    );
    app.open();
    await heading("Check your answers.");
    fireEvent.popState(window, {
      state: { view: { name: "question", position: 0 }, depth: 1 },
    });
    await heading("Check your answers.");
    click("Back to the start");
    expect(await heading("Six questions before you arrive.")).toBeTruthy();
  });

  test("does not hold back a guest who did not answer it", async () => {
    const app = await setup();
    const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
    await app.call("PUT", `/api/attempts/${attempt.id}/answers/0`, app.token, { optionIds: ["a"] });
    await retire(app, [attempt.questions[1].prompt, attempt.questions[3].prompt]);
    app.open();
    expect(await heading(attempt.questions[2].prompt)).toBeTruthy();
    await answer(3);
    expect(await heading(attempt.questions[4].prompt)).toBeTruthy();
    click("Previous question");
    click("Previous question");
    expect(await heading(attempt.questions[0].prompt)).toBeTruthy();
  });

  test("a second tab and a lost response also say that we removed the questions", async () => {
    const app = await setup();
    const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
    await app.answerAll(app.token, attempt);
    app.open();
    await heading("Check your answers.");
    click("Change answer 1");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    await retire(
      app,
      attempt.questions.map(({ prompt }: { prompt: string }) => prompt),
    );
    // The other tab sends the quiz, or this tab lost the response.
    const { body } = await app.call("POST", `/api/attempts/${attempt.id}/submit`, app.token);
    expect(body.error.code).toBe("attempt_void");
    fireEvent.click(options().find(({ checked }) => !checked)!);
    click("Review my answers");
    expect(await heading("This quiz cannot be scored.")).toBeTruthy();
  });

  test("a quiz with only removed questions starts again and uses no try", async () => {
    const app = await setup();
    const { body: attempt } = await app.call("POST", "/api/attempts", app.token);
    await retire(
      app,
      attempt.questions.map(({ prompt }: { prompt: string }) => prompt),
    );
    app.open();
    await heading("Check your answers.");
    click("Send my answers");
    await heading("This quiz cannot be scored.");
    click("Start again");
    expect(await heading("Six questions before you arrive.")).toBeTruthy();
    const { body } = await app.call("GET", "/api/invite", app.token);
    expect(body.attemptsRemaining).toBe(3);
  });
});

describe("a slow save", () => {
  /** Opens question 1, selects the first option and holds the answer of the server. */
  async function startSlowSave() {
    const app = await setup();
    app.open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    const server = Promise.withResolvers<null>();
    app.browser.fail = ({ method }) => (method === "PUT" ? server.promise : null);
    await answer(1);
    await screen.findByRole("button", { name: "Saving…" });
    return { ...app, finishSave: () => server.resolve(null) };
  }

  test("the guest cannot change the answer or leave the question", async () => {
    const { finishSave, currentAttempt, browser } = await startSlowSave();
    const group = screen.getByRole("group");
    expect(group.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(options()[1]!);
    expect(options().map(({ checked }) => checked)).toEqual([true, false, false, false]);
    click("Back to the start");
    click("Saving…");
    expect(screen.getByRole("img", { name: "Question 1 of 6" })).toBeTruthy();
    finishSave();
    await screen.findByRole("img", { name: "Question 2 of 6" });
    expect((await currentAttempt()).questions[0].selectedOptionIds).toEqual(["a"]);
    expect(browser.count("PUT", /./)).toBe(1);
  });

  test("a late result does not move a guest who used the back button of the browser", async () => {
    const { finishSave, currentAttempt } = await startSlowSave();
    fireEvent.popState(window, { state: { view: { name: "start" }, depth: 0 } });
    await heading(/Six questions/);
    finishSave();
    await waitFor(async () =>
      expect((await currentAttempt()).questions[0].selectedOptionIds).toEqual(["a"]),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await heading(/Six questions/);
    // The page knows the saved answer, so it continues at question 2.
    click("Continue the quiz");
    await screen.findByRole("img", { name: "Question 2 of 6" });
  });
});

test("the review stays locked while it sends, and the result shows after a browser back", async () => {
  const { open, browser } = await setup();
  open();
  await startAndAnswerAll();
  const server = Promise.withResolvers<null>();
  browser.fail = ({ method, url }) =>
    method === "POST" && url.endsWith("/submit") ? server.promise : null;
  click("Send my answers");
  await screen.findByRole("button", { name: "Sending…" });
  click("Change answer 2");
  click("Back to question 6");
  await heading("Check your answers.");
  fireEvent.popState(window, { state: { view: { name: "question", position: 5 }, depth: 6 } });
  await screen.findByRole("img", { name: "Question 6 of 6" });
  server.resolve(null);
  expect(await screen.findByText("Your score")).toBeTruthy();
});

describe("a second tab", () => {
  test("the review shows the answers of the server", async () => {
    const { open, call, currentAttempt, token } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    for (let number = 1; number <= 5; number += 1) await answer(number);
    await screen.findByRole("img", { name: "Question 6 of 6" });
    const attempt = await currentAttempt();
    await call("PUT", `/api/attempts/${attempt.id}/answers/0`, token, { optionIds: ["c"] });
    await answer(6);
    await heading("Check your answers.");
    const { prompt, options: choices } = attempt.questions[0];
    const row = screen.getByText(prompt).closest("li")!;
    expect(row.textContent).toContain(choices[2].text);
    expect(row.textContent).not.toContain(choices[0].text);
  });

  test("the back button of the browser also shows the answers of the server", async () => {
    const { open, call, currentAttempt, token } = await setup();
    open();
    await startAndAnswerAll();
    const attempt = await currentAttempt();
    await call("PUT", `/api/attempts/${attempt.id}/answers/0`, token, { optionIds: ["c"] });
    click("Change answer 2");
    await screen.findByRole("img", { name: "Question 2 of 6" });
    fireEvent.popState(window, { state: { view: { name: "review" }, depth: 7 } });
    await heading("Check your answers.");
    const { prompt, options: choices } = attempt.questions[0];
    expect(screen.getByText(prompt).closest("li")!.textContent).toContain(choices[2].text);
  });

  test("the result shows the number of tries of the server", async () => {
    const { open, call, currentAttempt, answerAll, token } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    const attempt = await currentAttempt();
    await answerAll(token, attempt);
    await call("POST", `/api/attempts/${attempt.id}/submit`, token);
    await answer(1);
    await heading("You passed.");
    expect(screen.getByText(/You have two more tries/)).toBeTruthy();
  });
});

describe("the submit and the retake", () => {
  test("a double click sends one request", async () => {
    const { open, browser } = await setup();
    open();
    await startAndAnswerAll();
    click("Send my answers");
    click("Sending…");
    await screen.findByText("Your score");
    expect(browser.count("POST", /submit$/)).toBe(1);
  });

  test("the back button of the browser does not open an old question", async () => {
    const { open } = await setup();
    open();
    await startAndAnswerAll();
    click("Send my answers");
    await screen.findByText("Your score");
    await waitFor(() => expect(window.history.state.depth).toBe(0));
    fireEvent.popState(window, { state: { view: { name: "question", position: 3 }, depth: 4 } });
    expect(screen.getByText("Your score")).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
  });

  test("the quiz that the guest sent in another tab opens the result", async () => {
    const { open, call, currentAttempt, answerAll, token } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    const attempt = await currentAttempt();
    await answerAll(token, attempt);
    await call("POST", `/api/attempts/${attempt.id}/submit`, token);
    await answer(1);
    expect(await heading("You passed.")).toBeTruthy();
  });

  test("a retake starts a new quiz, and the last try shows no retake action", async () => {
    const { open, completeQuiz, token, deps } = await setup();
    await completeQuiz(token, [0, 1, 2, 3, 4, 5]);
    const page = open();
    await heading("You did not pass this time.");
    click("Take the quiz again");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    page.unmount();

    const attemptId = deps.db.prepare("SELECT id FROM attempts ORDER BY rowid DESC").get()!.id;
    expect(correctOptions(deps.db, String(attemptId), 0)).not.toContain(
      wrongOption(deps.db, String(attemptId), 0),
    );
    await completeQuiz(token, [0, 1, 2, 3, 4, 5], true);
    await completeQuiz(token, [0, 1, 2, 3, 4, 5], true);
    open();
    await screen.findByText(/You have no more tries/);
    expect(screen.queryByRole("button", { name: "Take the quiz again" })).toBeNull();
  });

  test("a refused retake keeps the result and gives the true reason", async () => {
    const { open, ops, slug, completeQuiz, token } = await setup();
    const first = await completeQuiz(token);
    const second = await completeQuiz(token, [], true);
    const known = [...first.questions, ...second.questions].map(({ prompt }) => prompt);
    open();
    await heading("You passed.");
    const { body } = await ops("GET", `/api/buildings/${slug}/questions`);
    const retire = async (questions: { id: number }[]) => {
      for (const { id } of questions) {
        await ops("POST", `/api/questions/${id}/retire`, { reason: "Unclear rule" });
      }
    };
    // The guest knows each of the 12 questions that stay.
    await retire(
      body.questions.filter(({ prompt }: { prompt: string }) => !known.includes(prompt)),
    );
    click("Take the quiz again");
    const refused = await screen.findByText(/Without the questions you got right/);
    expect(refused.textContent).not.toMatch(/minutes|later/);
    expect(screen.getAllByText("100%").length).toBeGreaterThan(0);

    await retire(body.questions.slice(0, 16));
    click("Take the quiz again");
    const small = await screen.findByText(/This building does not have enough questions/);
    expect(small.textContent).not.toMatch(/you got right|minutes|later/);
  });

  test("the pages explain why a wrong choice takes points away", async () => {
    const { open, call, currentAttempt, answerAll, token, deps } = await setup();
    // Each question of this quiz has 2 right options.
    deps.db.exec(`DROP TRIGGER questions_content_is_immutable;
      UPDATE questions SET correct_option_ids = '["a","b"]'`);
    const { body: started } = await call("POST", "/api/attempts", token);
    const page = open();
    await screen.findByRole("img", { name: "Question 1 of 6" });
    expect(screen.getByRole("group").getAttribute("aria-describedby")).toBe("hint");
    expect(document.querySelector("#hint")!.textContent).toBe(
      "Select all that apply. A wrong choice takes points away.",
    );
    page.unmount();

    await answerAll(token, started);
    const save = (position: number, optionIds: string[]) =>
      call("PUT", `/api/attempts/${started.id}/answers/${position}`, token, { optionIds });
    await save(0, ["a", "c"]); // 1/2 - 1/2 = 0
    await save(1, ["a", "b", "c"]); // 2/2 - 1/2 = 2 points
    await save(2, ["a"]); // No wrong choice, so no penalty.
    await save(3, ["c", "d"]); // No right choice, so a penalty has nothing to take away.
    await call("POST", `/api/attempts/${started.id}/submit`, token);
    const { questions } = await currentAttempt();
    open();
    await heading(/You/);
    const card = (position: number) =>
      screen
        .getByRole("heading", { level: 3, name: questions[position].prompt })
        .closest("article")!.textContent;
    expect(card(0)).toContain("0 of 4 points");
    expect(card(0)).toContain("Your wrong choice took away all the points for the right one.");
    expect(card(1)).toContain("2 of 4 points");
    expect(card(1)).toContain("Your wrong choice took away some of the points for the right ones.");
    expect(card(2)).not.toContain("took away");
    expect(card(3)).toContain("You selected, but this is wrong");
    expect(card(3)).not.toContain("took away");
  });

  test("a result with all rules missed has no list of known rules", async () => {
    const { open, completeQuiz, token } = await setup();
    await completeQuiz(token, [0, 1, 2, 3, 4, 5]);
    open();
    await screen.findByText("Six rules to read again");
    expect(screen.queryByText(/you know$/)).toBeNull();
  });

  test("a result with no missed rule has no list of missed rules", async () => {
    const { open, completeQuiz, token } = await setup();
    await completeQuiz(token);
    open();
    await screen.findByText("Six rules you know");
    expect(screen.queryByText(/to read again/)).toBeNull();
    expect(screen.getByText("100%")).toBeTruthy();
  });
});

describe("the house rules", () => {
  const LINK = "Read the house rules";
  const TITLE = "Harbor Lofts — House Rules";
  const link = () => screen.queryByRole("button", { name: LINK });
  const hasFocus = async (name: string | RegExp) => {
    const title = await heading(name);
    await waitFor(() => expect(document.activeElement).toBe(title));
  };

  test("the start and the result have the link, and the question and the review do not", async () => {
    const { open } = await setup();
    open();
    await heading(/Six questions/);
    expect(link()).toBeTruthy();
    click("Start the quiz");
    for (let number = 1; number <= 6; number += 1) {
      await screen.findByRole("img", { name: `Question ${number} of 6` });
      expect(link()).toBeNull();
      await answer(number);
    }
    await heading("Check your answers.");
    expect(link()).toBeNull();
    click("Send my answers");
    await screen.findByText("Your score");
    expect(link()).toBeTruthy();
  });

  test.each([390, 1280])(
    "at %i px, the start opens them and the guest goes back",
    async (width) => {
      setWindow({ width });
      const { open } = await setup();
      open();
      await heading(/Six questions/);
      click(LINK);
      expect(screen.getByRole("status").textContent).toBe("Opening the house rules…");
      await hasFocus(TITLE);
      expect(document.title).toBe("House rules, Harbor Lofts");
      const names = screen.getAllByRole("heading", { level: 2 }).map((title) => title.textContent);
      expect(names).toHaveLength(9);
      const intro = screen.getByText(/^Welcome to Harbor Lofts.* every person you invite in\./);
      const first = screen.getByRole("heading", { name: "Check-in and check-out" });
      expect(intro.compareDocumentPosition(first)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect([names[0], names[8]]).toEqual(["Check-in and check-out", "Emergencies"]);
      expect(screen.getByText("4:00 PM").tagName).toBe("STRONG");
      expect(window.history.state).toMatchObject({ view: { name: "rules" }, depth: 1 });
      click("Back to the start");
      await hasFocus(/Six questions/);
      // The entry of the house rules must not stay behind the next screen.
      expect(window.history.state).toMatchObject({ depth: 0 });
      click("Start the quiz");
      await screen.findByRole("img", { name: "Question 1 of 6" });
      expect(window.history.state).toMatchObject({ depth: 1 });
    },
  );

  test("the result opens them, and both back buttons return to it without a connection", async () => {
    const { open, completeQuiz, token, browser } = await setup();
    await completeQuiz(token, [5]);
    open();
    await heading("You passed.");
    for (const goBack of [() => click("Back to my result"), () => window.history.back()]) {
      browser.fail = null;
      click(LINK);
      await hasFocus(TITLE);
      browser.fail = lostConnection;
      const count = browser.requests.length;
      goBack();
      await hasFocus("You passed.");
      expect(window.history.state).toMatchObject({ depth: 0 });
      expect(browser.requests).toHaveLength(count);
    }
  });

  test("a document without an introduction shows no empty block", async () => {
    const { open, source, ops, slug, runDueJobs } = await setup();
    open();
    await heading(/Six questions/);
    source.markdown = "# Harbor Lofts\n\n## Pool\n\nThe pool is closed.";
    await ops("POST", `/api/buildings/${slug}/refresh`);
    await runDueJobs();
    click(LINK);
    await heading("Harbor Lofts");
    expect(document.querySelectorAll(".markdown")).toHaveLength(1);
    expect(screen.getByText("The pool is closed.")).toBeTruthy();
  });

  test("the start has no link while a quiz is open", async () => {
    const { open, call, token } = await setup();
    await call("POST", "/api/attempts", token);
    open();
    await screen.findByRole("img", { name: "Question 1 of 6" });
    click("Back to the start");
    await heading(/Six questions/);
    expect(screen.getByRole("button", { name: "Continue the quiz" })).toBeTruthy();
    expect(link()).toBeNull();
  });

  describe("a history entry for them during a quiz", () => {
    const goToEntry = () =>
      fireEvent.popState(window, { state: { view: { name: "rules" }, depth: 1 } });

    test("opens the first question without an answer, also without a connection", async () => {
      const { open, browser, currentAttempt } = await setup();
      open();
      await heading(/Six questions/);
      click("Start the quiz");
      await answer(1);
      await screen.findByRole("img", { name: "Question 2 of 6" });
      click("Previous question");
      await screen.findByRole("img", { name: "Question 1 of 6" });
      browser.fail = lostConnection;
      goToEntry();
      await screen.findByRole("img", { name: "Question 2 of 6" });
      browser.fail = null;
      await answer(2);
      await screen.findByRole("img", { name: "Question 3 of 6" });
      expect((await currentAttempt()).questions[1].selectedOptionIds).toEqual(["a"]);
      expect(browser.count("GET", /rules$/)).toBe(0);
    });

    test("opens the review with the answers of the server if each question has one", async () => {
      const { open, browser, call, currentAttempt, token } = await setup();
      open();
      await startAndAnswerAll();
      const attempt = await currentAttempt();
      click("Change answer 2");
      await screen.findByRole("img", { name: "Question 2 of 6" });
      await call("PUT", `/api/attempts/${attempt.id}/answers/0`, token, { optionIds: ["c"] });
      goToEntry();
      await heading("Check your answers.");
      const { prompt, options: choices } = attempt.questions[0];
      expect(screen.getByText(prompt).closest("li")!.textContent).toContain(choices[2].text);
      expect(browser.count("GET", /rules$/)).toBe(0);
    });
  });

  test.each([
    ["a lost connection", lostConnection, /^Check your internet connection/],
    [
      "an error of the server",
      () => new Response("{}", { status: 500 }),
      /^The problem is on our side/,
    ],
  ])("%s gives an error, a retry and a way back", async (_, fail, message) => {
    const { open, browser } = await setup();
    open();
    await heading(/Six questions/);
    browser.fail = fail;
    click(LINK);
    await hasFocus("The house rules did not open.");
    expect(screen.getByRole("alert").textContent).toMatch(message);
    click("Back to the start");
    await heading(/Six questions/);

    click(LINK);
    await heading("The house rules did not open.");
    browser.fail = null;
    click("Try again");
    await hasFocus(TITLE);
    expect(browser.count("GET", /rules$/)).toBe(3);
  });

  test("a revoked link gives its page", async () => {
    const { open, ops, slug } = await setup();
    open();
    await heading(/Six questions/);
    const { body } = await ops("GET", `/api/buildings/${slug}/invites`);
    await ops("POST", `/api/invites/${body.invites[0].id}/revoke`);
    click(LINK);
    expect(await heading("This link is turned off.")).toBeTruthy();
  });

  test("the back button keeps its focus when the window changes its size", async () => {
    const { open } = await setup();
    open();
    await heading(/Six questions/);
    click(LINK);
    await hasFocus(TITLE);
    const back = () => screen.getByRole("button", { name: "Back to the start" });
    back().focus();
    for (const width of [700, 699]) {
      setWindow({ width });
      expect(document.activeElement).toBe(back());
    }
  });
});

describe("a wide window", () => {
  const isBefore = (first: Element, second: Element) =>
    (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

  test("has the header on each screen, and the actions follow the content", async () => {
    setWindow({ width: 768 });
    const { open } = await setup();
    open();
    await heading(/Six questions/);
    click("Start the quiz");
    await screen.findByRole("img", { name: "Question 1 of 6" });
    expect(within(screen.getByRole("banner")).getByText("Harbor Lofts")).toBeTruthy();
    const back = screen.getByRole("button", { name: "Back to the start" });
    expect(isBefore(options()[3]!, back)).toBe(true);
    expect(isBefore(back, screen.getByRole("button", { name: "Next question" }))).toBe(true);
    for (let number = 1; number <= 6; number += 1) await answer(number);
    await heading("Check your answers.");
    expect(screen.getByRole("banner")).toBeTruthy();
    click("Back to question 6");
    await screen.findByRole("img", { name: "Question 6 of 6" });
  });

  test.each([
    [899, false],
    [900, true],
  ])("at %i px, the retake is before the rules: %s", async (width, isFirst) => {
    setWindow({ width });
    const { open, completeQuiz, token } = await setup();
    await completeQuiz(token, [5]);
    open();
    await heading("You passed.");
    const retake = screen.getByRole("button", { name: "Take the quiz again" });
    expect(isBefore(retake, screen.getByText("One rule to read again"))).toBe(isFirst);
  });
});

describe("a window that changes its size", () => {
  const focused = () => document.activeElement!.textContent;

  test.each([
    [699, false],
    [700, true],
  ])("at %i px, the question has the wide layout: %s", async (width, isWide) => {
    const { open, call, token } = await setup();
    await call("POST", "/api/attempts", token);
    open();
    await screen.findByRole("img", { name: "Question 1 of 6" });
    // The page is open, so this also tests that it sees the change.
    setWindow({ width });
    expect(screen.queryByRole("banner") !== null).toBe(isWide);
  });

  test("the question keeps its focus, its answer and its error", async () => {
    const { open, call, token } = await setup();
    await call("POST", "/api/attempts", token);
    open();
    await screen.findByRole("img", { name: "Question 1 of 6" });
    click("Next question");
    fireEvent.click(options()[1]!);
    const next = screen.getByRole("button", { name: "Next question" });
    for (const width of [700, 900, 899, 699]) {
      next.focus();
      setWindow({ ...DESKTOP, width });
      expect(document.activeElement).toBe(next);
      expect(options()[1]!.checked).toBe(true);
    }
    const back = () => screen.getByRole("button", { name: "Back to the start" });
    back().focus();
    for (const width of [700, 699, 700]) {
      setWindow({ width });
      expect(document.activeElement).toBe(back());
    }
  });

  test("the review keeps its focus", async () => {
    const { open, call, answerAll, token } = await setup();
    await answerAll(token, (await call("POST", "/api/attempts", token)).body);
    open();
    await heading("Check your answers.");
    for (const name of ["Send my answers", "Back to question 6"]) {
      const button = () => screen.getByRole("button", { name });
      button().focus();
      for (const width of [700, 699]) {
        setWindow({ width });
        expect(document.activeElement).toBe(button());
      }
    }
  });

  test("the result keeps its focus, and a button without the focus does not take it", async () => {
    const { open, completeQuiz, token } = await setup();
    await completeQuiz(token, [5]);
    open();
    await heading("You passed.");
    setWindow({ width: 900 });
    expect(focused()).toBe("You passed.");
    screen.getByRole("button", { name: "Take the quiz again" }).focus();
    for (const width of [899, 900]) {
      setWindow({ width });
      expect(focused()).toBe("Take the quiz again");
    }
  });

  test("the style sheet and the page have the same widths", () => {
    const widths = (text: string) => [
      ...new Set([...text.matchAll(/min-width: (\d+)px\)/g)].map(([, width]) => Number(width))),
    ];
    const css = readFileSync("web/src/guest/guest.css", "utf8");
    expect(widths(css)).toEqual([700, 900]);
    expect(widths(`${media.WIDE} ${media.DESKTOP} ${media.KEYBOARD}`)).toEqual([700, 900]);
  });
});

describe("the keys of the question screen", () => {
  const press = (key: string, init: KeyboardEventInit = {}, target: Element = document.body) =>
    fireEvent.keyDown(target, { key, ...init });
  const checked = () =>
    options()
      .map((input) => (input.checked ? "x" : "-"))
      .join("");

  /** Opens question 1. With `multiple`, each question has more than one right option. */
  async function openQuestion({ multiple = false, size = DESKTOP as Window } = {}) {
    setWindow(size);
    const app = await setup();
    app.deps.db.exec(`DROP TRIGGER questions_content_is_immutable;
      UPDATE questions SET correct_option_ids = '${multiple ? '["a","b"]' : '["a"]'}'`);
    await app.call("POST", "/api/attempts", app.token);
    app.open();
    await screen.findByRole("img", { name: "Question 1 of 6" });
    // The screen adds its key listener in an effect. A key that comes before the effect is lost.
    await act(async () => {});
    return app;
  }

  test("a letter or a number selects one option, and Enter opens the next question", async () => {
    const { currentAttempt } = await openQuestion();
    press("b");
    expect(checked()).toBe("-x--");
    expect(document.activeElement).toBe(options()[1]);
    press("4");
    press("5");
    press("e");
    expect(checked()).toBe("---x");
    press("C");
    expect(checked()).toBe("--x-");
    press("Enter");
    await screen.findByRole("img", { name: "Question 2 of 6" });
    expect((await currentAttempt()).questions[0].selectedOptionIds).toEqual(["c"]);
  });

  test("a second press of the same key clears an option of a multiple question", async () => {
    await openQuestion({ multiple: true });
    press("a");
    press("3");
    expect(checked()).toBe("x-x-");
    press("a");
    expect(checked()).toBe("--x-");
  });

  test("Enter without an answer asks for one and sends nothing", async () => {
    const { browser } = await openQuestion();
    press("Enter");
    expect(screen.getByRole("alert").textContent).toBe("Choose an answer to continue.");
    expect(browser.count("PUT", /./)).toBe(0);
  });

  test("a modifier key and a key that stays down do nothing", async () => {
    const { browser } = await openQuestion();
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
      press("a", { [modifier]: true });
    }
    press("a", { repeat: true });
    expect(checked()).toBe("----");
    press("a");
    press("Enter", { repeat: true });
    // `fireEvent` returns false if the page stops the native submit of the browser.
    expect(press("Enter", { metaKey: true }, options()[0])).toBe(false);
    expect(browser.count("PUT", /./)).toBe(0);
  });

  test("Enter on a control stays with the browser, and a text field keeps its letters", async () => {
    const { browser } = await openQuestion();
    press("a");
    expect(press("Enter", {}, options()[0])).toBe(true);
    expect(press("Enter", {}, screen.getByRole("button", { name: "Back to the start" }))).toBe(
      true,
    );
    const field = document.body.appendChild(document.createElement("input"));
    press("b", {}, field);
    field.remove();
    expect(checked()).toBe("x---");
    expect(browser.count("PUT", /./)).toBe(0);
  });

  test("the keys do nothing while the answer is saved", async () => {
    const { browser, currentAttempt } = await openQuestion();
    const server = Promise.withResolvers<null>();
    browser.fail = ({ method }) => (method === "PUT" ? server.promise : null);
    press("a");
    press("Enter");
    await screen.findByRole("button", { name: "Saving…" });
    press("b");
    press("Enter");
    expect(checked()).toBe("x---");
    server.resolve(null);
    await screen.findByRole("img", { name: "Question 2 of 6" });
    expect((await currentAttempt()).questions[0].selectedOptionIds).toEqual(["a"]);
    expect(browser.count("PUT", /./)).toBe(1);
  });

  test("the option shows its key and keeps its role and name", async () => {
    const { currentAttempt } = await openQuestion();
    const [first] = (await currentAttempt()).questions[0].options;
    const option = screen.getByRole("radio", { name: first.text });
    expect(option.getAttribute("aria-keyshortcuts")).toBe("A 1");
    expect(option.closest("label")!.querySelector("kbd")!.textContent).toBe("A");
  });

  test.each<[string, Window]>([
    ["a phone", { width: 390 }],
    ["a small window", { ...DESKTOP, width: 899 }],
    ["a large touch screen", { width: 1180 }],
    ["a pen on a large screen", { ...DESKTOP, hover: "none" }],
    ["a television with a remote", { ...DESKTOP, pointer: "coarse" }],
  ])("%s has no keys and shows none", async (_, size) => {
    await openQuestion({ size });
    expect(document.querySelector("kbd")).toBeNull();
    expect(screen.queryByRole("button", { name: /answer keys/ })).toBeNull();
    press("a");
    expect(checked()).toBe("----");
  });

  test("the keys start at exactly 900 px", async () => {
    await openQuestion({ size: { ...DESKTOP, width: 900 } });
    press("a");
    expect(checked()).toBe("x---");
  });

  test("the keys act with the focus on an option, as in a browser", async () => {
    await openQuestion();
    press("a");
    press("c", {}, document.activeElement!);
    expect(checked()).toBe("--x-");
    expect(document.activeElement).toBe(options()[2]);
  });

  test("a key of an unfinished word does nothing", async () => {
    await openQuestion();
    press("a", { isComposing: true });
    expect(checked()).toBe("----");
  });

  test.each<[string, string, KeyboardEventInit]>([
    ["a Cyrillic letter at the place of B", "и", { code: "KeyB" }],
    ["a Greek letter at the place of B", "β", { code: "KeyB" }],
    ["a French digit key without Shift", "é", { code: "Digit2" }],
    ["a French digit key with Shift", "2", { code: "Digit2", shiftKey: true }],
    ["the number pad", "2", { code: "Numpad2" }],
  ])("%s selects option B", async (_, key, init) => {
    await openQuestion();
    press(key, init);
    expect(checked()).toBe("-x--");
  });

  test.each<[string, string, KeyboardEventInit]>([
    ["the letter Q at the place of A", "q", { code: "KeyA" }],
    ["Shift with a letter", "B", { code: "KeyB", shiftKey: true }],
    ["Shift with a digit that gives a sign", "@", { code: "Digit2", shiftKey: true }],
    ["Ctrl with a Cyrillic letter", "и", { code: "KeyB", ctrlKey: true }],
    ["the number pad without Num Lock", "ArrowDown", { code: "Numpad2" }],
  ])("%s does nothing", async (_, key, init) => {
    await openQuestion();
    press(key, init);
    expect(checked()).toBe("----");
  });

  describe("the control for the keys", () => {
    const keysOff = () => screen.getByRole("button", { name: "Turn off answer keys" });

    test("turns the letters and the digits off and on, and Enter stays", async () => {
      await openQuestion();
      expect(screen.getByRole("status").textContent).toBe(
        "Keys A to D or 1 to 4 choose an answer. Enter continues.",
      );
      const button = keysOff();
      button.focus();
      fireEvent.click(button);
      expect(screen.getByRole("status").textContent).toBe(
        "The answer keys are off. Enter continues.",
      );
      expect(document.activeElement).toBe(button);
      expect(document.querySelector("kbd, [aria-keyshortcuts]")).toBeNull();
      press("a");
      press("1");
      expect(checked()).toBe("----");
      press("Enter");
      expect(screen.getByRole("alert").textContent).toBe("Choose an answer to continue.");

      click("Turn on answer keys");
      expect(document.querySelectorAll("kbd")).toHaveLength(4);
      press("a");
      expect(checked()).toBe("x---");
    });

    test("keeps the choice for the next question and for a later visit", async () => {
      const { open, token } = await openQuestion();
      fireEvent.click(keysOff());
      await answer(1);
      await screen.findByRole("img", { name: "Question 2 of 6" });
      expect(screen.getByRole("button", { name: "Turn on answer keys" })).toBeTruthy();
      expect(JSON.stringify(localStorage)).not.toContain(token);
      cleanup();

      open();
      await screen.findByRole("img", { name: "Question 2 of 6" });
      press("a");
      expect(checked()).toBe("----");
      click("Turn on answer keys");
      cleanup();
      open();
      await screen.findByRole("img", { name: "Question 2 of 6" });
      expect(keysOff()).toBeTruthy();
    });

    test("works for the visit if the browser refuses the storage", async () => {
      vi.stubGlobal("localStorage", undefined);
      await openQuestion();
      fireEvent.click(keysOff());
      await answer(1);
      await screen.findByRole("img", { name: "Question 2 of 6" });
      expect(screen.getByRole("button", { name: "Turn on answer keys" })).toBeTruthy();
    });
  });

  test("each error comes into view with the main button, also with the same text", async () => {
    const { browser } = await openQuestion();
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    expect(scroll).not.toHaveBeenCalled();
    press("Enter");
    expect(scroll).toHaveBeenCalledTimes(1);
    press("Enter");
    expect(scroll).toHaveBeenCalledTimes(2);
    press("a");
    expect(scroll).toHaveBeenCalledTimes(2);
    browser.fail = lostConnection;
    press("Enter");
    await screen.findByText(/Your answer is not saved/);
    expect(scroll).toHaveBeenCalledTimes(3);
    for (const [index, element] of scroll.mock.contexts.entries()) {
      expect(scroll.mock.calls[index]).toEqual([{ block: "nearest" }]);
      expect((element as Element).contains(screen.getByRole("alert"))).toBe(true);
      expect((element as Element).contains(screen.getByRole("button", { name: "Try again" }))).toBe(
        true,
      );
    }
  });

  test("the focus stays on the option during a save and after an error", async () => {
    const { browser } = await openQuestion();
    const server = Promise.withResolvers<null>();
    browser.fail = async () => (await server.promise) ?? lostConnection();
    press("a");
    const option = options()[0]!;
    fireEvent.submit(option.closest("form")!);
    await screen.findByRole("button", { name: "Saving…" });
    // jsdom keeps the focus on a disabled control, but a browser does not.
    expect(option.matches(":disabled")).toBe(false);
    server.resolve(null);
    await screen.findByText(/Your answer is not saved/);
    expect(document.activeElement).toBe(option);
  });
});

test("the token never appears in a request URL, a request body or a log", async () => {
  const { open, browser, token, logs } = await setup();
  open();
  await startAndAnswerAll();
  click("Send my answers");
  await screen.findByText("Your score");
  expect(browser.requests.length).toBeGreaterThan(8);
  expect(JSON.stringify(browser.requests)).not.toContain(token);
  expect(logs.join()).not.toContain(token);
});
