// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { queryAll } from "../../src/db/database.ts";
import { saveSuggestions } from "../../src/rule-updates/audiences.ts";
import type { Audience } from "../../src/rule-updates/contract.ts";
import { DeskApp } from "../../web/src/desk/desk-app.tsx";
import { ruleUpdatesApp, sideText } from "../support/rule-updates.ts";
import { OPS_TOKEN } from "../support/test-app.ts";
import { connectBrowser, lostConnection, resetBrowserAfterEach } from "./browser.ts";

// These tests use the real server behind the front desk page. Each one is a sequence of events in
// which the page was older than the house rules or than the server.

const writeText = vi.fn<Clipboard["writeText"]>();
resetBrowserAfterEach();
beforeEach(() => {
  writeText.mockReset().mockResolvedValue();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
});

type App = Awaited<ReturnType<typeof ruleUpdatesApp>>;

const doc = (sections: Record<string, string>) =>
  `# Oak\n${Object.entries(sections)
    .map(([name, body]) => `\n## ${name}\n\n${body}\n`)
    .join("")}`;

async function openDesk(app: App) {
  const browser = connectBrowser(app as never);
  sessionStorage.setItem("pentice.operations", OPS_TOKEN);
  window.history.replaceState(null, "", "/desk");
  render(<DeskApp />);
  await screen.findByRole("heading", { name: "Decided rules" });
  return browser;
}

const review = () => screen.getByRole("group", { name: "To review" });
const itemOf = (text: RegExp) =>
  [...review().querySelectorAll<HTMLElement>("li.update")].find((item) =>
    text.test(item.querySelector(".change")!.textContent),
  )!;
const item = (text: RegExp) => within(itemOf(text));
const selectedIn = (text: RegExp) =>
  [...itemOf(text).querySelectorAll<HTMLInputElement>("input[type=radio]:checked")].map(
    (radio) => radio.closest("label")!.textContent,
  );
const approveAll = () => screen.getByRole<HTMLButtonElement>("button", { name: "Approve all" });
const decisions = (browser: Awaited<ReturnType<typeof openDesk>>) =>
  browser.requests.filter(({ url }) => url.endsWith("/rule-audiences"));
const copiedTexts = () => screen.getByRole("group", { name: "Copied, not marked as sent" });

/** Stores the suggestion of the model for the rule with this text. */
async function suggest(app: App, text: RegExp, audience: Audience) {
  const { review: list } = await app.updates();
  const sides = list.flatMap(({ now, before }) => [now, before]);
  const side = sides.find((rule) => rule && text.test(sideText(rule)!))!;
  const [building] = queryAll<{ id: number }>(app.deps.db, "SELECT id FROM buildings");
  saveSuggestions(app.deps.db, app.clock.now, building!.id, [
    { ruleKey: side.ruleKey, audience, model: "a model" },
  ]);
}

/** The building publishes this text, and the person reads it from the page. */
async function readNow(app: App, markdown = app.source.markdown) {
  app.wait(1);
  app.source.markdown = markdown;
  const button = () => screen.getByRole("button", { name: "Read the house rules now" });
  fireEvent.click(button());
  await waitFor(() => expect(button().getAttribute("aria-disabled")).toBe("false"));
}

/** A page with one copied text. */
async function withCopiedText() {
  const app = await ruleUpdatesApp();
  await app.publish(doc({ A: "- Be quiet at 10 PM." }));
  await app.book("GUEST");
  await app.publish(doc({ A: "- Be quiet at 9 PM." }));
  await app.decideAll(() => "everyone");
  const browser = await openDesk(app);
  fireEvent.click(screen.getByRole("button", { name: "Copy the text for GUEST" }));
  const again = await screen.findByRole("button", { name: "Copy again: GUEST" });
  const { handoffs } = await app.updates();
  return { app, browser, again, id: handoffs[0]!.id };
}

const three = (quiet: string, pool: string, checkout: string) =>
  doc({
    A: `- Be quiet at ${quiet} PM.`,
    B: `- The pool costs $${pool}.`,
    C: `- Checkout is at ${checkout} AM.`,
  });

test.each(["a read of the house rules", "the approval of another change"])(
  "an answer does not stay for a rule whose paragraph changed, after %s",
  async (cause) => {
    const app = await ruleUpdatesApp();
    await app.publish(doc({ Deposit: "Ask the front desk.", Noise: "- Be quiet at 10 PM." }));
    await app.book("NO-CAR", { hasCar: "no" });
    const deposit = "The deposit is $50. This is only for guests with a car.";
    await app.publish(
      doc({ Deposit: `Ask the front desk.\n\n${deposit}`, Noise: "- Be quiet at 9 PM." }),
    );
    await openDesk(app);
    fireEvent.click(item(/The deposit is/).getByRole("radio", { name: /with a car/ }));
    expect(selectedIn(/The deposit is/)).toEqual([expect.stringMatching(/with a car/)]);

    // The building removes the second sentence. The deposit is now for each guest.
    const next = doc({
      Deposit: "Ask the front desk.\n\nThe deposit is $50.",
      Noise: "- Be quiet at 9 PM.",
    });
    app.wait(1);
    app.source.markdown = next;
    if (cause === "a read of the house rules") {
      fireEvent.click(screen.getByRole("button", { name: "Read the house rules now" }));
    } else {
      await app.publish(next);
      fireEvent.click(item(/Be quiet/).getByRole("radio", { name: /Each guest/ }));
      fireEvent.click(item(/Be quiet/).getByRole("button", { name: "Approve" }));
    }
    await waitFor(() => expect(review().textContent).not.toContain("This is only"));
    await waitFor(() => expect(approveAll().getAttribute("aria-disabled")).toBeNull());

    // The person made the choice for another text, so the item has no answer now.
    expect(selectedIn(/The deposit is/)).toEqual([]);
    expect(approveAll().disabled).toBe(true);
  },
);

test("an approval of one change and of the list at the same time sends one request", async () => {
  const app = await ruleUpdatesApp();
  await app.publish(
    doc({ A: "- Be quiet at 10 PM.", B: "- The pool costs $5.", C: "- Checkout is at 11 AM." }),
  );
  await app.book("GUEST");
  await app.publish(
    doc({ A: "- Be quiet at 9 PM.", B: "- The pool costs $6.", C: "- Checkout is at 10 AM." }),
  );
  const browser = await openDesk(app);
  for (const name of [/quiet/, /pool/, /Checkout/]) {
    fireEvent.click(item(name).getByRole("radio", { name: /Each guest/ }));
  }
  fireEvent.click(item(/quiet/).getByRole("button", { name: "Approve" }));
  fireEvent.click(approveAll());
  await waitFor(() => expect(review().textContent).not.toContain("quiet"));
  expect(decisions(browser)).toHaveLength(1);
  expect(review().textContent).not.toContain("This list changed while the page was open");
  expect(selectedIn(/pool/)).toEqual([expect.stringMatching(/Each guest/)]);
  expect(selectedIn(/Checkout/)).toEqual([expect.stringMatching(/Each guest/)]);
});

test("Copy again on a page that is older than the house rules shows the warning", async () => {
  const app = await ruleUpdatesApp();
  await app.publish(doc({ A: "- Be quiet at 10 PM." }));
  await app.book("GUEST");
  await app.publish(doc({ A: "- Be quiet at 9 PM." }));
  await app.decideAll(() => "everyone");
  await openDesk(app);
  fireEvent.click(screen.getByRole("button", { name: "Copy the text for GUEST" }));
  const again = await screen.findByRole("button", { name: "Copy again: GUEST" });
  // The hourly read brings a new version, and another person approves it.
  await app.publish(doc({ A: "- Be quiet at 8 PM." }));
  await app.decideAll(() => "everyone");
  fireEvent.click(again);
  const copied = within(screen.getByRole("group", { name: "Copied, not marked as sent" }));
  expect(await copied.findByText(/Do not send this text/)).toBeTruthy();
  expect(copied.queryByText("Copied.")).toBeNull();
  expect(copied.queryByRole("button", { name: "Copy again: GUEST" })).toBeNull();
});

test("a booking change after a save without an answer goes to the server", async () => {
  const app = await ruleUpdatesApp();
  await app.book("GUEST", { hasCar: "no" });
  const browser = await openDesk(app);
  fireEvent.click(await screen.findByRole("button", { name: "Change booking GUEST" }));
  const dialog = within(screen.getByRole("dialog"));
  const setCar = (value: string) =>
    fireEvent.change(dialog.getByLabelText("Car"), { target: { value } });
  const save = () => fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
  browser.fail = async ({ method, body }) => {
    if (method !== "PUT") return null;
    // The server stores the change, and the answer does not come back.
    await app.change("GUEST", body as object);
    return lostConnection();
  };
  setCar("yes");
  save();
  await dialog.findByText(/We cannot reach the server/);
  browser.fail = null;
  // The person puts the old value back. The page does not know what the server has.
  setCar("no");
  save();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const { body } = await app.ops("GET", `${app.path}/bookings`);
  expect(body.bookings[0].hasCar).toBe("no");
});

test("an answer for an older text does not come back after a later decision", async () => {
  const app = await ruleUpdatesApp();
  const band = "\n- A wristband costs $5.";
  const rules = (pool: string, gym: string) =>
    doc({ Pool: `- Swim with care.${pool}`, Gym: `- Wipe the machines.${gym}` });
  await app.publish(rules("", ""));
  await app.book("GUEST");
  await app.publish(rules(band, ""));
  await suggest(app, /wristband/, "everyone");
  await openDesk(app);
  fireEvent.click(item(/wristband/).getByRole("radio", { name: /with a car/ }));

  // The rule moves below "Gym". The answer was for the text below "Pool".
  await readNow(app, rules("", band));
  expect(selectedIn(/wristband/)).toEqual([]);
  fireEvent.click(item(/wristband/).getByRole("radio", { name: /Each guest/ }));
  fireEvent.click(item(/wristband/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(review().textContent).toContain("No change waits"));

  // The rule moves back, so its text is the one of the first answer again.
  await readNow(app, rules(band, ""));
  expect(selectedIn(/wristband/)).toEqual([
    expect.stringMatching(/Each guest.*Your earlier choice/),
  ]);
});

test("an answer that ended does not become the suggestion", async () => {
  const app = await ruleUpdatesApp();
  await app.publish(doc({ Deposit: "Ask the desk.", Noise: "- Be quiet at 10 PM." }));
  await app.book("NO-CAR", { hasCar: "no" });
  const rules = (more: string) =>
    doc({ Deposit: `Ask the desk.\n\nThe deposit is $50. ${more}`, Noise: "- Be quiet at 9 PM." });
  await app.publish(rules("It is for each guest."));
  await suggest(app, /^The deposit is/, "car");
  await suggest(app, /^It is for each/, "everyone");
  await openDesk(app);
  // The person does not agree with the suggestion.
  fireEvent.click(item(/The deposit is/).getByRole("radio", { name: /Each guest/ }));

  await app.publish(rules("It is for each guest. Pay at the desk."));
  await suggest(app, /^Pay at/, "everyone");
  fireEvent.click(item(/Be quiet/).getByRole("radio", { name: /Each guest/ }));
  fireEvent.click(item(/Be quiet/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(review().textContent).toContain("is approved"));

  expect(selectedIn(/The deposit is/)).toEqual([]);
  expect(item(/The deposit is/).getByText(/changed after your answer/)).toBeTruthy();
  expect(approveAll().disabled).toBe(true);
  // A new answer is an answer for the new text.
  fireEvent.click(item(/The deposit is/).getByRole("radio", { name: /Each guest/ }));
  expect(item(/The deposit is/).queryByText(/changed after your answer/)).toBeNull();
  expect(approveAll().disabled).toBe(false);
});

test("an approval that the server already has keeps the other answers", async () => {
  const app = await ruleUpdatesApp();
  await app.publish(three("10", "5", "11"));
  await app.book("GUEST");
  await app.publish(three("9", "6", "10"));
  const browser = await openDesk(app);
  for (const name of [/quiet/, /pool/, /Checkout/]) {
    fireEvent.click(item(name).getByRole("radio", { name: /Each guest/ }));
  }
  browser.fail = async ({ url, method, body }) => {
    if (!url.endsWith("/rule-audiences")) return null;
    // The server stores the approval, and the answer does not come back.
    await app.ops(method, url, body);
    return lostConnection();
  };
  fireEvent.click(item(/quiet/).getByRole("button", { name: "Approve" }));
  await item(/quiet/).findByText(/We cannot reach the server/);
  browser.fail = null;
  fireEvent.click(item(/quiet/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(review().textContent).not.toContain("quiet"));
  expect(
    await within(review()).findByText("This list changed while the page was open. Check it again."),
  ).toBeTruthy();
  expect(selectedIn(/pool/)).toEqual([expect.stringMatching(/Each guest/)]);
  expect(selectedIn(/Checkout/)).toEqual([expect.stringMatching(/Each guest/)]);
  // The next approval starts, so the refusal did not leave the form closed.
  fireEvent.click(item(/pool/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(review().textContent).not.toContain("pool"));
  expect(selectedIn(/Checkout/)).toEqual([expect.stringMatching(/Each guest/)]);
});

test("an action ends only when the page has the newest list", async () => {
  const app = await ruleUpdatesApp();
  await app.publish(three("10", "5", "11"));
  await app.book("GUEST");
  await app.publish(three("9", "6", "11"));
  const browser = await openDesk(app);
  fireEvent.click(item(/quiet/).getByRole("radio", { name: /Each guest/ }));
  const reads: (() => void)[] = [];
  browser.fail = async ({ url, method }) => {
    if (method === "GET" && url.endsWith("/rule-updates")) {
      await new Promise<void>((resolve) => reads.push(resolve));
    }
    return null;
  };
  fireEvent.click(item(/quiet/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(reads).toHaveLength(1));
  // A second action starts a newer read. The page ignores the result of the first one.
  app.wait(1);
  fireEvent.click(screen.getByRole("button", { name: "Read the house rules now" }));
  await waitFor(() => expect(reads).toHaveLength(2));
  reads[0]!();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(review().textContent).toContain("quiet");
  expect(review().textContent).not.toContain("is approved");
  reads[1]!();
  await waitFor(() => expect(review().textContent).toContain("is approved"));
  expect(review().textContent).not.toContain("quiet");
});

test.each(["sent", "discard"] as const)(
  "Copy again of a text that another person closed says so: %s",
  async (action) => {
    const { app, again, id } = await withCopiedText();
    await app.closeHandoff(id, action);
    fireEvent.click(again);
    const message = "Another person closed the text for GUEST. Do not send it.";
    expect(await within(copiedTexts()).findByText(message)).toBeTruthy();
  },
);

test("Copy again says that it did not check the text when the read fails", async () => {
  const { app, browser, again } = await withCopiedText();
  await app.publish(doc({ A: "- Be quiet at 8 PM." }));
  await app.decideAll(() => "everyone");
  browser.fail = ({ method }) => (method === "GET" ? lostConnection() : null);
  fireEvent.click(again);
  const message = "Copied, but the app could not check that this text is current.";
  expect(await within(copiedTexts()).findByText(message)).toBeTruthy();
});

test("a booking field that the server refused does not go out again", async () => {
  const app = await ruleUpdatesApp();
  await app.book("GUEST", { arrivalDate: "2026-06-10", departureDate: "2026-06-14" });
  const browser = await openDesk(app);
  fireEvent.click(await screen.findByRole("button", { name: "Change booking GUEST" }));
  const dialog = within(screen.getByRole("dialog"));
  const set = (label: string, value: string) =>
    fireEvent.change(dialog.getByLabelText(label), { target: { value } });
  const save = () => fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
  // Another desk saves a shorter stay. This page does not know it.
  await app.change("GUEST", { arrivalDate: "2026-06-11", departureDate: "2026-06-12" });
  set("Arrival date", "2026-06-13");
  save();
  await dialog.findByText(/must not be after/);
  set("Arrival date", "2026-06-10");
  set("Car", "yes");
  save();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const saves = browser.requests.filter(({ method }) => method === "PUT");
  expect(saves.at(-1)!.body).toEqual({ hasCar: "yes" });
  const { body } = await app.ops("GET", `${app.path}/bookings`);
  expect(body.bookings[0]).toMatchObject({ arrivalDate: "2026-06-11", hasCar: "yes" });
});

test("Cancel after a save without an answer reads the bookings again", async () => {
  const app = await ruleUpdatesApp();
  await app.book("GUEST", { hasCar: "no" });
  const browser = await openDesk(app);
  fireEvent.click(await screen.findByRole("button", { name: "Change booking GUEST" }));
  const dialog = within(screen.getByRole("dialog"));
  browser.fail = async ({ method, body }) => {
    if (method !== "PUT") return null;
    await app.change("GUEST", body as object);
    return lostConnection();
  };
  fireEvent.change(dialog.getByLabelText("Car"), { target: { value: "yes" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
  await dialog.findByText(/We cannot reach the server/);
  browser.fail = null;
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  const row = () => screen.getByRole("button", { name: "Change booking GUEST" }).closest("tr")!;
  await waitFor(() => expect(row().textContent).toContain("Car: yes"));
});

test("a read that fails after an approval keeps the answers of the person", async () => {
  const app = await ruleUpdatesApp();
  const rules = (hall: string, gym: string) =>
    doc({ Hall: `- Swim with care.${hall}`, Gym: `- Wipe the machines.${gym}` });
  await app.publish(rules("\n- Be quiet at 10 PM.", ""));
  await app.book("GUEST-1");
  await app.publish(rules("", "\n- Be quiet at 10 PM."));
  await app.book("GUEST-2", { hasCar: "no" });
  await app.publish(rules("", "\n- Be quiet at 9 PM."));
  await suggest(app, /9 PM/, "everyone");
  const browser = await openDesk(app);
  // The rule of 9 PM is in two changes. The person does not agree with its suggestion.
  for (const radio of within(review()).getAllByRole("radio", { name: /with a car/ })) {
    fireEvent.click(radio);
  }
  browser.fail = ({ method }) => (method === "GET" ? lostConnection() : null);
  fireEvent.click(item(/New rule/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(review().textContent).toContain("is approved"));
  browser.fail = null;

  // The page has the old list. The other change must not show the suggestion now.
  expect(selectedIn(/Before/).length).toBeGreaterThan(0);
  for (const label of selectedIn(/Before/)) expect(label).toMatch(/with a car/);
  fireEvent.click(item(/Before/).getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(decisions(browser)).toHaveLength(2));
  const sent = decisions(browser)[1]!.body as { decisions: { audience: Audience }[] };
  expect(new Set(sent.decisions.map(({ audience }) => audience))).toEqual(new Set(["car"]));
});

test("a booking answer that the page cannot read counts as no answer", async () => {
  const app = await ruleUpdatesApp();
  await app.book("GUEST", { hasCar: "no" });
  const browser = await openDesk(app);
  fireEvent.click(await screen.findByRole("button", { name: "Change booking GUEST" }));
  const dialog = within(screen.getByRole("dialog"));
  const setCar = (value: string) =>
    fireEvent.change(dialog.getByLabelText("Car"), { target: { value } });
  const save = () => fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
  browser.fail = async ({ method, body }) => {
    if (method !== "PUT") return null;
    // The server stores the change. A proxy replaces the answer with its own page.
    await app.change("GUEST", body as object);
    return new Response("<html>gateway</html>", { status: 200 });
  };
  setCar("yes");
  save();
  await dialog.findByText(/The server has a problem/);
  browser.fail = null;
  setCar("no");
  save();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const { body } = await app.ops("GET", `${app.path}/bookings`);
  expect(body.bookings[0].hasCar).toBe("no");
});

test("Cancel during a save without an answer reads the bookings again", async () => {
  const app = await ruleUpdatesApp();
  await app.book("GUEST", { hasCar: "no" });
  const browser = await openDesk(app);
  fireEvent.click(await screen.findByRole("button", { name: "Change booking GUEST" }));
  const dialog = within(screen.getByRole("dialog"));
  let loseAnswer!: () => void;
  const answer = new Promise<void>((resolve) => {
    loseAnswer = resolve;
  });
  let isStored = false;
  browser.fail = async ({ method, body }) => {
    if (method !== "PUT") return null;
    await app.change("GUEST", body as object);
    isStored = true;
    await answer;
    return lostConnection();
  };
  fireEvent.change(dialog.getByLabelText("Car"), { target: { value: "yes" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save booking" }));
  await waitFor(() => expect(isStored).toBe(true));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  browser.fail = null;
  loseAnswer();
  const row = () => screen.getByRole("button", { name: "Change booking GUEST" }).closest("tr")!;
  await waitFor(() => expect(row().textContent).toContain("Car: yes"));
});
