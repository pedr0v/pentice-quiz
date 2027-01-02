// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";
import { DeskApp } from "../../web/src/desk/desk-app.tsx";
import { ruleUpdatesApp } from "../support/rule-updates.ts";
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
  expect(review().textContent).not.toContain("The house rules changed while this page was open");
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
