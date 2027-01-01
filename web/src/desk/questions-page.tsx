import { type FormEvent, useEffect, useState } from "react";
import type { RULE_CHANGED } from "../../../src/db/questions.ts";
import type { Gate } from "../../../src/domain/gates.ts";
import { useAction } from "../shared/use-action.ts";
import { capitalize, percent, plural } from "../shared/words.ts";
import type { BankQuestion, Job, MissedQuestions, RunPage, StrategyName } from "./api.ts";
import { dayOf, momentOf, nextRunOf } from "./dates.ts";
import { useData, useDesk } from "./desk.tsx";
import {
  Badge,
  Notice,
  type Retirable,
  RetireDialog,
  SectionHead,
  TableBox,
  useFirst,
} from "./parts.tsx";

const SHOWN_QUESTIONS = 10;
const SHOWN_RETIRED = 10;
const SHOWN_RUNS = 5;
const SHOWN_JOBS = 5;
const POLL_MS = 3000;

const STRATEGIES: Record<StrategyName, string> = {
  by_section: "By section",
  by_risk: "By risk",
  by_past_mistakes: "By past mistakes",
};

const STRATEGY_TOPICS: Record<StrategyName, string> = {
  by_section: "Each section",
  by_risk: "The rules with the highest risk",
  by_past_mistakes: "The rules that guests miss",
};

export function QuestionsPage() {
  const { api, building, reloadBuildings } = useDesk();
  const { slug, name, activeQuestions, ready } = building;
  const { data, error, reload } = useData(async () => {
    const [{ questions }, missed, runPage, { jobs }] = await Promise.all([
      api.questions(slug),
      api.missed(slug),
      api.runs(slug),
      api.jobs(slug),
    ]);
    return { questions, missed, runPage, jobs };
  });

  // The page follows a job that works now, until it ends.
  const isWorking = data?.jobs.some(isDue) ?? false;
  useEffect(() => {
    if (!isWorking) return;
    const timer = setTimeout(() => {
      void Promise.all([reload(), reloadBuildings().catch(() => {})]);
    }, POLL_MS);
    return () => clearTimeout(timer);
    // Each new answer of the API starts the next wait.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [data, isWorking]);

  if (!data)
    return error ? <Notice>{error}</Notice> : <p className="opening">Reading the question bank…</p>;
  const { questions, missed, runPage, jobs } = data;
  const active = questions.filter(({ retiredAt }) => retiredAt === null);
  const retired = questions.filter(isRetired);

  return (
    <>
      <div className="page-head with-side">
        <div className="page-title">
          <h1>
            {activeQuestions === 0
              ? `No question is ready for ${name} yet.`
              : `${activeQuestions} ${plural(activeQuestions, "question is", "questions are")} ready for ${name}.`}
          </h1>
          <p className="intro">
            {!ready && "A quiz needs at least 5 questions. "}
            {writtenBy(active, runPage.totals)}
          </p>
        </div>
        <ReadRules onChange={reload} />
      </div>
      <Rejections rejected={runPage.totals.rejected} />
      <Questions
        active={active}
        missed={missed}
        hasRetired={retired.length > 0}
        onChange={reload}
      />
      {retired.length > 0 && <RetiredQuestions retired={retired} />}
      <Runs page={runPage} onChange={reload} />
      <Jobs jobs={jobs} />
      <Notice>{error}</Notice>
    </>
  );
}

const isDue = ({ status, runAt }: Job) =>
  status === "running" || (status === "queued" && new Date(runAt) <= new Date());

const sumOf = (rejected: RunPage["totals"]["rejected"]) =>
  rejected.reduce((sum, { count }) => sum + count, 0);

function writtenBy(active: BankQuestion[], { accepted, rejected }: RunPage["totals"]): string {
  const written = accepted + sumOf(rejected);
  const fromSeed = active.filter(({ source }) => source === "seed").length;
  const parts = [];
  if (written > 0) {
    parts.push(
      `The models wrote ${written} ${plural(written, "question")}. The checks kept ${accepted} and rejected ${sumOf(rejected)}.`,
    );
  }
  if (fromSeed < active.length) {
    parts.push("A guest sees a question of the models only after it passes each check.");
  }
  if (fromSeed > 0) {
    parts.push(
      `${fromSeed === active.length ? "All" : fromSeed} ready ${plural(fromSeed, "question comes", "questions come")} from the reviewed set.`,
      "They passed the automatic checks, but the checker model did not read them.",
    );
  }
  return parts.join(" ") || "The app writes them in the background. This page updates itself.";
}

function ReadRules({ onChange }: { onChange: () => Promise<void> }) {
  const { api, building, describe, reloadBuildings } = useDesk();
  const { busy, error, run } = useAction(describe);
  const { lastCheckedAt, rulesChangedAt } = building;
  return (
    <div className="read-rules">
      <div>
        House rules last read {momentOf(lastCheckedAt).replace(", ", " at ")}.{" "}
        {lastCheckedAt === rulesChangedAt
          ? "This text is new."
          : `No change since ${dayOf(rulesChangedAt)}.`}
      </div>
      <button
        type="button"
        className="button strong"
        aria-disabled={busy}
        onClick={() =>
          void run(async () => {
            await api.readRules(building.slug);
            await Promise.all([onChange(), reloadBuildings()]);
          })
        }
      >
        {busy ? "Reading the house rules…" : "Read the house rules now"}
      </button>
      <Notice>{error}</Notice>
    </div>
  );
}

const GATE_LABELS: Record<Gate, string> = {
  schema: "Wrong shape",
  grounding: "The quote is not in the house rules",
  numbers: "A number does not fit the rule",
  duplicate: "Same fact as a question in the bank",
  verifier: "The checker model did not agree",
};

function Rejections({ rejected }: Pick<RunPage["totals"], "rejected">) {
  const total = sumOf(rejected);
  const most = rejected[0]?.count ?? 0; // The API gives the largest number first.
  return (
    <section>
      <SectionHead
        title={
          most === 0
            ? "Rejected questions"
            : `Why ${total} ${plural(total, "question was", "questions were")} rejected`
        }
      >
        {most > 0 && (
          <p>Each row shows one check, how many questions it stopped, and one example.</p>
        )}
      </SectionHead>
      {most === 0 && <p className="empty">The checks have rejected no question.</p>}
      {most > 0 && (
        <ul className="rows">
          {rejected.map(({ gate, count, example }) => (
            <li key={gate} className="rejection">
              <div className="rejection-count">
                <div className="strong">{GATE_LABELS[gate as Gate]}</div>
                <div className="rejection-bar">
                  <div style={{ width: `${(count / most) * 68}%` }} />
                  <span>{count}</span>
                </div>
              </div>
              <div className="rejection-example">
                <Example {...example} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A candidate is the raw output of a model, so it can have any shape. */
function Example({ candidate, reason }: { candidate: unknown; reason: string }) {
  const { prompt } = (candidate ?? {}) as { prompt?: unknown };
  return (
    <>
      {typeof prompt === "string" && <div>“{prompt}”</div>}
      <div className="quiet">{reason}</div>
    </>
  );
}

const RETIREMENT = "A retired question keeps its history and leaves new quizzes.";

function Questions({
  active,
  missed,
  hasRetired,
  onChange,
}: {
  active: BankQuestion[];
  missed: MissedQuestions;
  hasRetired: boolean;
  onChange: () => Promise<void>;
}) {
  const [retiring, setRetiring] = useState<Retirable | null>(null);
  // The API ranks the questions. A question without an answer comes last.
  const ranks = new Map(missed.questions.map(({ questionId }, rank) => [questionId, rank]));
  const rankOf = ({ id }: BankQuestion) => ranks.get(id) ?? ranks.size;
  const rows = active
    .toSorted((a, b) => rankOf(a) - rankOf(b))
    .map((question) => ({ question, answers: missed.questions[rankOf(question)] }));
  const { shown, button } = useFirst(rows, SHOWN_QUESTIONS);
  return (
    <section>
      <SectionHead title="Questions">
        {active.length > 0 && (
          <p className="wide">
            {shown.length} of {active.length}, most missed first.{!hasRetired && ` ${RETIREMENT}`}
          </p>
        )}
      </SectionHead>
      {active.length === 0 && <p className="empty">The bank has no active question.</p>}
      {active.length > 0 && (
        <TableBox label="Questions" className="questions">
          <thead>
            <tr>
              <th scope="col">Section</th>
              <th scope="col">Question</th>
              <th scope="col">Answers</th>
              <th scope="col">Written</th>
              <th scope="col" className="number">
                Asked
              </th>
              <th scope="col" className="number">
                Missed
              </th>
              <th scope="col">
                <span className="hidden">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map(({ question, answers }) => (
              <tr key={question.id}>
                <th scope="row">{question.section}</th>
                <td>{question.prompt}</td>
                <td>{question.correctOptionIds.length > 1 ? "Several" : "One"}</td>
                <td>
                  {question.source === "seed"
                    ? "Reviewed set"
                    : STRATEGIES[question.strategy as StrategyName]}
                </td>
                <td className="number">{answers?.asked ?? 0}</td>
                <td className="number">
                  {answers && (
                    <span className={answers.needsReview ? "strong" : undefined}>
                      {percent(Math.round(answers.missRate * 100))}
                    </span>
                  )}
                </td>
                <td className="row-action">
                  <button
                    type="button"
                    className="button light small"
                    aria-label={`Retire: ${question.prompt}`}
                    onClick={() => setRetiring(question)}
                  >
                    Retire
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </TableBox>
      )}
      {button}
      {retiring && (
        <RetireDialog question={retiring} onDone={onChange} onClose={() => setRetiring(null)} />
      )}
    </section>
  );
}

type RetiredQuestion = BankQuestion & { retiredAt: string; retiredReason: string };

const isRetired = (question: BankQuestion): question is RetiredQuestion =>
  question.retiredAt !== null;

// The page takes only the type from the server file, because that file needs the database.
const APP_REASON: typeof RULE_CHANGED = "rule_changed";

function RetiredQuestions({ retired }: { retired: RetiredQuestion[] }) {
  const { shown, button } = useFirst(
    retired.toSorted((a, b) => Date.parse(b.retiredAt) - Date.parse(a.retiredAt)),
    SHOWN_RETIRED,
  );
  return (
    <section>
      <SectionHead title="Retired questions">
        <p className="wide">
          {shown.length} of {retired.length}, newest first. {RETIREMENT}
        </p>
      </SectionHead>
      <TableBox label="Retired questions" className="retired">
        <thead>
          <tr>
            <th scope="col">Section</th>
            <th scope="col">Question</th>
            <th scope="col">Retired</th>
            <th scope="col">Reason</th>
          </tr>
        </thead>
        <tbody>
          {shown.map(({ id, section, prompt, retiredAt, retiredReason }) => (
            <tr key={id}>
              <th scope="row">{section}</th>
              <td>{prompt}</td>
              <td>{capitalize(dayOf(retiredAt))}</td>
              <td>{retiredReason === APP_REASON ? "The house rules changed" : retiredReason}</td>
            </tr>
          ))}
        </tbody>
      </TableBox>
      {button}
    </section>
  );
}

const RUN_STATES = {
  running: <Badge tone="outline">Running</Badge>,
  completed: <Badge tone="neutral">Completed</Badge>,
  failed: <Badge tone="attention">Failed</Badge>,
};

function Runs({ page, onChange }: { page: RunPage; onChange: () => Promise<void> }) {
  const { runs, nextCursor } = page;
  const { api, building, describe } = useDesk();
  const [strategy, setStrategy] = useState<StrategyName>("by_section");
  const [message, setMessage] = useState<string | null>(null);
  const { busy, error, run } = useAction(describe);
  const { shown, button } = useFirst(runs, SHOWN_RUNS);

  function submit(event: FormEvent): void {
    event.preventDefault();
    setMessage(null);
    void run(async () => {
      const { queued } = await api.startRun(building.slug, strategy);
      setMessage(
        queued
          ? "The job is in the queue. If the bank already has these questions, the job writes nothing."
          : "The same job is already in the queue.",
      );
      await onChange();
    });
  }
  return (
    <section>
      <div className="section-head with-form">
        <h2>Generation runs</h2>
        <form className="inline-form" onSubmit={submit}>
          <div className="field">
            <label htmlFor="strategy">What the new questions cover</label>
            <select
              id="strategy"
              value={strategy}
              onChange={(event) => setStrategy(event.target.value as StrategyName)}
            >
              {Object.entries(STRATEGY_TOPICS).map(([name, topic]) => (
                <option key={name} value={name}>
                  {topic}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className="button primary" aria-disabled={busy}>
            Write questions
          </button>
        </form>
      </div>
      <Notice>{error ?? message}</Notice>
      {runs.length === 0 ? (
        <p className="empty">No run yet.</p>
      ) : (
        <TableBox label="Generation runs" className="runs">
          <thead>
            <tr>
              <th scope="col">Started</th>
              <th scope="col">Strategy</th>
              <th scope="col">Writer model</th>
              <th scope="col">Checker model</th>
              <th scope="col" className="number">
                Written
              </th>
              <th scope="col" className="number">
                Kept
              </th>
              <th scope="col" className="after-number">
                Result
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((item) => (
              <tr key={item.id}>
                <th scope="row">{capitalize(momentOf(item.startedAt))}</th>
                <td>{STRATEGIES[item.strategy as StrategyName]}</td>
                <td>{item.generatorModel ?? (item.usedSeed ? "Reviewed set" : "")}</td>
                <td>{item.verifierModel}</td>
                <td className="number">{item.candidates}</td>
                <td className="number">{item.accepted}</td>
                <td className="after-number">{RUN_STATES[item.status]}</td>
              </tr>
            ))}
          </tbody>
        </TableBox>
      )}
      {button}
      {nextCursor !== null && <p className="quiet">The list has the {runs.length} latest runs.</p>}
    </section>
  );
}

function jobName({ kind, payload }: Job): string {
  switch (kind) {
    case "generate_questions": {
      const { strategy } = payload as { strategy: StrategyName };
      return {
        by_section: "Write questions for each section",
        by_risk: "Write questions on the riskiest rules",
        by_past_mistakes: "Write questions from past mistakes",
      }[strategy];
    }
    case "carry_over_questions":
      return "Check the questions against the new house rules";
    case "refresh_document":
      return "Check the house rules for changes";
    case "suggest_audiences":
      return "Suggest who gets each changed rule";
    case "expire_attempts":
      return "Close unfinished quizzes";
    default:
      return kind;
  }
}

function jobState(job: Job) {
  if (job.status === "running") return <Badge tone="outline">Running</Badge>;
  if (job.status === "succeeded") return <Badge tone="neutral">Completed</Badge>;
  if (job.status === "failed") return <Badge tone="attention">Failed</Badge>;
  return job.attempts > 0 ? (
    <Badge tone="attention">Will retry</Badge>
  ) : (
    <Badge tone="neutral">Scheduled</Badge>
  );
}

const JOB_ORDER = { running: 0, queued: 1, failed: 2, succeeded: 3 };

function Jobs({ jobs }: { jobs: Job[] }) {
  const { shown, button } = useFirst(
    jobs.toSorted((a, b) => JOB_ORDER[a.status] - JOB_ORDER[b.status]),
    SHOWN_JOBS,
  );
  return (
    <section>
      <SectionHead title="Background jobs">
        <p>A job is saved in the database, so a restart does not lose it.</p>
      </SectionHead>
      <TableBox label="Background jobs" className="jobs">
        <thead>
          <tr>
            <th scope="col">Job</th>
            <th scope="col">State</th>
            <th scope="col" className="number">
              Tries
            </th>
            <th scope="col" className="after-number">
              Next run
            </th>
            <th scope="col">Last error</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((job) => (
            <tr key={job.id}>
              <th scope="row">{jobName(job)}</th>
              <td>{jobState(job)}</td>
              <td className="number">
                {job.attempts === 0 ? 0 : `${job.attempts} of ${job.maxAttempts}`}
              </td>
              <td className="after-number">
                {job.status === "queued" && capitalize(nextRunOf(job.runAt))}
              </td>
              <td>
                {job.status !== "succeeded" && job.lastError && (
                  <div className="error-text" title={job.lastError}>
                    {job.lastError}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </TableBox>
      {button}
    </section>
  );
}
