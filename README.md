# Pentice pre-arrival quiz

The app builds a quiz from the house rules of a building. A guest answers the quiz before arrival.
The app scores each answer and shows the front desk which rules guests misunderstand.

This README is a placeholder. The full version comes with the last build step.

## Run

1. Install Node 26 or later.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and set the values.
4. Run `npm start`.
5. Follow the calls in `docs/flow.http`.

## Checks

```sh
npm run lint && npm run typecheck && npm test
```

## How a question enters the bank

A question passes five gates in this order. The app stores each rejection with its gate and reason.

1. Schema: the question has the right shape and names a real section.
2. Grounding: each quote is a verbatim part of that section. The app then replaces the quote with
   its complete sentences, because a quote can omit a "not" that comes before it.
3. Numbers: each number, price and time of a correct option is in these sentences.
   Each number of the prompt is in the section.
4. Duplicate: no active question of the building has the same prompt or the same fact.
5. Verifier: a second LLM call answers the question from the section and finds the same options.

## Scoring of a question with more than one correct option

`points = 4 × max(0, correct options found / correct options - wrong options selected / wrong options)`

The literal reading of the brief has no penalty: the points are the share of correct options found.
That reading gives full points to a guest who selects each option. The app subtracts the share of
wrong options, so that answer gives 0 points. The penalty is a decision. It is strict in these cases:

| Correct options | Selected         | App  | Literal reading |
| --------------- | ---------------- | ---- | --------------- |
| 2               | 1 right          | 2    | 2               |
| 2               | 1 right, 1 wrong | 0    | 2               |
| 2               | 2 right, 1 wrong | 2    | 4               |
| 3               | 2 right          | 2.67 | 2.67            |
| 3               | 2 right, 1 wrong | 0    | 2.67            |
| 2 or 3          | all 4 options    | 0    | 4               |

## Strategies

A generation strategy decides which text the generator receives. Each question stores its strategy.

| Name               | The generator receives                      | The quiz selects                                          |
| ------------------ | ------------------------------------------- | --------------------------------------------------------- |
| `by_section`       | each section that lacks questions           | questions from many sections, in document order           |
| `by_risk`          | the 8 sentences with the highest risk score | the questions with the highest risk, the highest last     |
| `by_past_mistakes` | the rules that guests missed most           | the questions that guests miss most, the most missed last |

- The app generates `by_section` after a registration. Operations starts the others with
  `POST /api/buildings/:slug/generations`.
- `POST /api/attempts` accepts a `strategy`. The default is `by_section`.
- The last question has the highest weight, so the order is a part of the strategy.
- Without statistics, `by_past_mistakes` generates nothing, and the quiz uses `by_section`.

## Retake

- A guest never gets a question again after a fully right answer. The same applies to each other
  question about the same fact.
- A question with a wrong or partial answer can return.
- If fewer than 5 questions remain, the app refuses the retake with `503 retake_not_ready`. It also
  queues a job that generates more questions. The same job runs a maximum of one time per day.

## Job queue

The `jobs` table holds the work, and one loop in the Node process runs it. A restart loses no job.

- A claim gives the job a lease of 60 seconds. The worker renews the lease while the job runs.
- After a crash, the lease ends and the next claim takes the job again.
- A failed job runs again after 30 seconds, 2, 8 and 32 minutes. Then its status is `failed`.
- A generation job stores each batch. A second run asks only for the sections that lack questions.
- On `SIGTERM`, the app waits a maximum of 10 seconds for the job. Then it returns the job to the queue.
- `GET /api/jobs?status=failed` shows the failed jobs and their errors.

## Changed house rules

The app downloads each document again every `REFRESH_INTERVAL_MINUTES`. A new text is a new version.

- A question on an unchanged section stays available, with its ID and its statistics.
- A question on a changed section must pass gates 2, 3 and 5 on the new text.
- If its answer is not correct any more, the app retires it with the reason `rule_changed`.
- If the verifier gives no answer, the question waits outside new quizzes and the job runs again.
- An attempt in progress stays on its version.

## Live eval

`npm run eval` measures each model of `LLM_MODELS` on the labeled sets in `eval/`.
It needs `OPENROUTER_API_KEY`. To measure one model, run `npm run eval -- <model>`.

One model needs 57 requests, or more if the app repairs an output.
OpenRouter permits 50 requests per day on free models, or 1000 after a credit purchase of $10.

### Gate

`npm run eval -- --gate` exits with code 1 in these cases:

- `catch_rate` is below `EVAL_MIN_CATCH_RATE`.
- `false_rejection_rate` is above `EVAL_MAX_FALSE_REJECTION`.
- `unanswered_rate` is above `EVAL_MAX_UNANSWERED_RATE`.
- A rate has no data, because the model did not answer.

The three limits have no default value. No run with a real model exists yet, so a value would be a
guess. Set the limits after the first measured run, and record them here.

The GitHub Actions workflow `Eval gate` runs the same command. A person starts it. A pull request
does not run it, because free models have rate limits and their output changes between runs.

## Langfuse

Langfuse stores the traces of the LLM calls and the results of the eval. It is optional. Set
`LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` to start it. Without both keys, the app and the
eval send nothing. A Langfuse failure never fails a run, a job or a request.

| Langfuse receives                      | Content                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------ |
| One trace per generation run           | building, document hash, strategy, run ID                                |
| One span per batch                     | the gate result of each candidate                                        |
| One generation per LLM call            | model, role, position in the fallback list, input, output, tokens, error |
| One trace per carry-over job           | the counts and the verifier calls                                        |
| Scores of a run                        | `acceptance_rate`, `verifier_disagreement_rate`, `used_seed`             |
| Score of a candidate                   | `gate`: `accepted`, or the gate that rejected it                         |
| Experiments `generator` and `verifier` | each item of the eval and its measures                                   |

Langfuse never receives a guest reference, an invite, an attempt or an answer. A test reads each
payload of the SDK and checks this. The app also switches off the host detection of
OpenTelemetry, because it sends the user name and the command line.

The labeled sets stay in git. With keys, `npm run eval` runs the same functions through
`langfuse.experiment.run`. The table and the JSON file are the same as without keys.

### Not used

- **LLM judges of Langfuse.** The verifier is a part of the product. It must reject a question
  also when a third service is down. The eval has labeled answers, so plain code can measure it.
- **Prompt management.** The prompts stay in git, so a pull request shows each prompt change.
- **Hosted datasets and annotation queues.** They are a next step when more than one person labels
  cases.

### Improvement loop

1. Operations retires a bad question and gives a reason. That question passed all gates, so it is
   the most useful failure.
2. A developer adds it to `eval/bad-set.json` with the gate that must reject it.
3. The developer changes a gate or a prompt and runs `npm run eval`.
4. The developer compares the new run with the previous run in Langfuse. The name of a run holds
   the model and the commit.

## Runtime notes

- `@langfuse/otel` 6 needs `@opentelemetry/sdk-node` below version 0.300. A later version is not
  compatible with its peer dependencies.
- Node runs the TypeScript files directly. There is no build step for the server.
- The Node 26 documentation gives `node:sqlite` the stability level "1.2 - Release candidate".
- Node 26.11 renames `DatabaseSync` to `Database` and keeps the old name as an alias. The app uses
  the old name, because it also works on earlier Node 26 versions.
