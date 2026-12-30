import { useEffect, useState } from "react";
import { useAction } from "../shared/use-action.ts";
import type { HouseRulesView } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import {
  BackAction,
  BackBar,
  type Describe,
  GuestHeader,
  Heading,
  MainAction,
  useMovingFocus,
  useTitle,
} from "./parts.tsx";
import { useMedia, WIDE } from "./use-media.ts";

/** The current house rules of the building. The guest can go back in each state of the request. */
export function RulesScreen({
  building,
  backLabel,
  onBack,
  onLoad,
  describe,
}: {
  building: string;
  backLabel: string;
  onBack: () => void;
  onLoad: () => Promise<HouseRulesView>;
  describe: Describe;
}) {
  const { busy, error, errorCount, run } = useAction(describe);
  const [rules, setRules] = useState<HouseRulesView | null>(null);
  const isWide = useMedia(WIDE);
  const backRef = useMovingFocus();
  useTitle(`House rules, ${building}`);

  const load = () => run(async () => setRules(await onLoad()));
  useEffect(() => {
    void load();
    // Each visit of this screen makes a new component, so one read is enough.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {isWide && <GuestHeader building={building} />}
      <main className="screen column">
        {isWide ? (
          <div className="rules-back">
            <BackAction label={backLabel} onBack={onBack} busy={false} buttonRef={backRef} />
          </div>
        ) : (
          <BackBar label={backLabel} onBack={onBack} busy={false} buttonRef={backRef}>
            House rules
          </BackBar>
        )}
        {rules && (
          <>
            <div className="intro rules-intro">
              <Heading className="title-medium">{rules.title}</Heading>
            </div>
            {rules.intro !== "" && <Markdown text={rules.intro} />}
            {rules.sections.map(({ name, text }) => (
              <section key={name} className="rules-section">
                <h2>{name}</h2>
                <Markdown text={text} />
              </section>
            ))}
          </>
        )}
        {!rules && errorCount === 0 && (
          <p className="lead rules-intro" role="status">
            Opening the house rules…
          </p>
        )}
        {!rules && errorCount > 0 && (
          <>
            <div className="intro rules-intro">
              <Heading className="title-medium">The house rules did not open.</Heading>
            </div>
            <div className="space" />
            <MainAction
              label="Try again"
              busyLabel="Opening…"
              busy={busy}
              error={error}
              errorCount={errorCount}
              onClick={() => void load()}
            />
          </>
        )}
      </main>
    </>
  );
}
