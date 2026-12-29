import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError } from "../shared/api.ts";
import { Brand } from "../shared/brand.tsx";
import { useAction } from "../shared/use-action.ts";
import { AddBuilding } from "./add-building.tsx";
import { type BuildingView, type DeskApi, deskApi } from "./api.ts";
import { describeError, DeskContext } from "./desk.tsx";
import { GuestsPage } from "./guests-page.tsx";
import { Notice } from "./parts.tsx";
import { QuestionsPage } from "./questions-page.tsx";

const TOKEN_KEY = "pentice.operations";

type Session = { api: DeskApi; buildings: BuildingView[] };

export function DeskApp() {
  const [session, setSession] = useState<Session | null>(null);
  const [isOpening, setIsOpening] = useState(() => sessionStorage.getItem(TOKEN_KEY) !== null);
  const [message, setMessage] = useState<string | null>(null);

  /** Forgets a token that does not work any more. Returns the text for another error. */
  function describe(error: unknown): string | null {
    if (error instanceof ApiError && error.status === 401) {
      sessionStorage.removeItem(TOKEN_KEY);
      setSession(null);
      setMessage("This token is not right. Check it and try again.");
      return null;
    }
    return describeError(error);
  }

  async function open(token: string): Promise<void> {
    const api = deskApi(token);
    const { buildings } = await api.buildings();
    sessionStorage.setItem(TOKEN_KEY, token);
    setMessage(null);
    setSession({ api, buildings });
  }

  useEffect(() => {
    const token = sessionStorage.getItem(TOKEN_KEY);
    if (token === null) return;
    open(token)
      .catch((error: unknown) =>
        setMessage(describe(error) ?? "This token does not work any more."),
      )
      .finally(() => setIsOpening(false));
    // The saved token opens the page one time.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (isOpening) {
    return (
      <>
        <DeskBand />
        <p className="page opening">Opening the front desk…</p>
      </>
    );
  }
  if (session === null) {
    return <TokenForm message={message} open={open} describe={describe} />;
  }
  const { api, buildings } = session;
  return (
    <DeskPages
      api={api}
      buildings={buildings}
      describe={describe}
      reloadBuildings={async () => {
        const next = await api.buildings();
        setSession({ api, buildings: next.buildings });
      }}
    />
  );
}

function TokenForm({
  message,
  open,
  describe,
}: {
  message: string | null;
  open: (token: string) => Promise<void>;
  describe: (error: unknown) => string | null;
}) {
  const [token, setToken] = useState("");
  const { busy, error, run } = useAction(describe);
  useEffect(() => {
    document.title = "Front desk";
  }, []);
  function submit(event: FormEvent): void {
    event.preventDefault();
    void run(() => open(token.trim()));
  }
  return (
    <>
      <DeskBand />
      <main className="page gate">
        <h1>Front desk</h1>
        <p className="intro">
          Enter the operations token of your team. This tab keeps it until you close it.
        </p>
        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="token">Operations token</label>
            <input
              id="token"
              type="password"
              autoComplete="off"
              required
              // An HTTP header cannot hold a space or a letter outside ASCII.
              pattern="[!-~]+"
              title="Letters, digits and marks, without spaces"
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </div>
          <button type="submit" className="button primary" aria-disabled={busy}>
            {busy ? "Opening…" : "Open the front desk"}
          </button>
        </form>
        <Notice>{error ?? message}</Notice>
      </main>
    </>
  );
}

const PAGES = [
  { path: "/desk", title: "Guests and rules", Page: GuestsPage },
  { path: "/desk/questions", title: "Question bank", Page: QuestionsPage },
];

function DeskPages({
  api,
  buildings,
  describe,
  reloadBuildings,
}: {
  api: DeskApi;
  buildings: BuildingView[];
  describe: (error: unknown) => string | null;
  reloadBuildings: () => Promise<void>;
}) {
  // The URL holds the building, so a reload and the other page show the same one.
  const [slug, setSlug] = useState(() =>
    new URLSearchParams(window.location.search).get("building"),
  );
  const building = buildings.find((item) => item.slug === slug) ?? buildings[0];
  const { Page, title } = PAGES.find(({ path }) => path === window.location.pathname) ?? PAGES[0]!;
  const query = building ? `?building=${building.slug}` : "";

  useEffect(() => {
    document.title = building ? `${title}, ${building.name}` : title;
  }, [title, building]);

  function select(next: string): void {
    window.history.replaceState(null, "", `?building=${next}`);
    setSlug(next);
  }

  return (
    <>
      <DeskBand>
        <nav aria-label="Front desk">
          {PAGES.map((page) => (
            <a
              key={page.path}
              href={`${page.path}${query}`}
              aria-current={page.title === title ? "page" : undefined}
            >
              {page.title}
            </a>
          ))}
        </nav>
        {building && (
          <select
            aria-label="Building"
            value={building.slug}
            onChange={(event) => select(event.target.value)}
          >
            {buildings.map((item) => (
              <option key={item.slug} value={item.slug}>
                {item.name}
              </option>
            ))}
          </select>
        )}
      </DeskBand>
      <main className="page">
        {building ? (
          <DeskContext value={{ api, building, describe, reloadBuildings }}>
            <Page key={building.slug} />
          </DeskContext>
        ) : (
          <div className="page-head">
            <h1>Add your first building.</h1>
            <p className="intro">
              The app reads its house rules and writes the questions for the quiz.
            </p>
          </div>
        )}
        {(!building || Page === QuestionsPage) && <AddBuilding api={api} describe={describe} />}
      </main>
    </>
  );
}

/** The dark band at the top of each desk page. The navigation is on it. */
function DeskBand({ children }: { children?: ReactNode }) {
  return (
    <header className="desk-band">
      <div className="desk-header">
        <Brand />
        {children}
      </div>
    </header>
  );
}
