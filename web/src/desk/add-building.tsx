import { type FormEvent, useState } from "react";
import { useAction } from "../shared/use-action.ts";
import type { DeskApi } from "./api.ts";
import { Notice, SectionHead } from "./parts.tsx";

export function AddBuilding({
  api,
  describe,
}: {
  api: DeskApi;
  describe: (error: unknown) => string | null;
}) {
  const [url, setUrl] = useState("");
  const { busy, error, run } = useAction(describe);
  function submit(event: FormEvent): void {
    event.preventDefault();
    void run(async () => {
      const { slug } = await api.addBuilding(url.trim());
      window.location.assign(`/desk/questions?building=${slug}`);
    });
  }
  return (
    <section>
      <SectionHead title="Add a building" />
      <form className="inline-form add-building" onSubmit={submit}>
        <div className="field">
          <label htmlFor="rules-url">Link to the house rules, as a Markdown file</label>
          <input
            id="rules-url"
            type="url"
            required
            placeholder="https://example.com/house-rules.md"
            autoComplete="off"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </div>
        <button type="submit" className="button primary" aria-disabled={busy}>
          {busy ? "Reading the rules…" : "Add building"}
        </button>
      </form>
      <Notice>{error}</Notice>
    </section>
  );
}
