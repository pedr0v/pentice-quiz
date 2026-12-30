# Pentice pre-arrival quiz

1. The app reads the house rules of a building from a Markdown URL.
2. One LLM writes questions about the rules. Each question of the LLM must pass five gates before a guest
   sees it. The reviewed questions in `seed/` pass the four gates that need no LLM.
3. A guest opens an invite link, answers 5 to 8 questions, and sees the score with the quoted rules.
4. The front desk sees the result of each guest and the rules that guests miss most.
5. A changed document makes a new version, and the app checks each question against the new text.

![The front desk page with the most missed rules and the guests](docs/screenshots/desk-guests-desktop.png)

`docs/screenshots/` shows each screen and each state. A stubbed model wrote the data in these images.

## Run

You need Node 26 or later. You do not need an API key.

```sh
npm ci
npm run build
npm run demo
```

The demo registers the two buildings of the challenge and prints the address of the front desk and the
operations token. The token is new at each start. The demo is for one machine only: it listens on `127.0.0.1`,
and it reads house rules from private addresses. Create a quiz link there, then open it in another tab. Without an LLM
API key, the app uses the reviewed questions in `seed/`.

To run with your own values, copy `.env.example` to `.env`, set `OPS_TOKEN` and `HOUSE_RULES_URLS`, and
run `npm start`. `OPS_TOKEN` needs 16 characters or more, because a person can guess a short token. The app
does not start with a shorter one. `docs/flow.http` holds the same flow as HTTP calls.

**With only one LLM key**, set `OPENROUTER_API_KEY` or `GEMINI_API_KEY` in `.env`, and do not change `LLM_MODELS`. The
app leaves out the model of the other provider and logs the missing variable. One model then has both roles, without a
fallback model. If your list has no model of a provider with a key, the app stops and names the missing variable.

| Command                                | Function                                                   |
| -------------------------------------- | ---------------------------------------------------------- |
| `npm run lint` and `npm run typecheck` | static checks                                              |
| `npm test`                             | all tests, with a fake LLM and no network                  |
| `npm run dev` and `npm run dev:web`    | the server and the pages, with a reload after a change     |
| `npm run eval`                         | the live eval of the models. See [Eval](#eval)             |
| `docker build -t pentice-quiz .`       | the production image. `fly.toml` holds the Fly.io settings |

For a live change of the pages, run `npm run dev` and `npm run dev:web`, then open `http://localhost:5173/desk`. A
new invite link opens the same live pages with `PUBLIC_BASE_URL=http://localhost:5173`.

## Architecture

```text
  Guest phone                    Front desk browser
  /q#<invite token>              /desk
       |                              |
       |  Bearer invite token         |  Bearer operations token
       v                              v
+-----------------------------------------------------------+
| One Node process                                          |
|                                                           |
|  Hono API and static pages            Job worker          |
|  attempts, scoring, statistics        one job at a time   |
|       |                                 |        |        |
|       v                                 v        |        |
|  +-----------------------------------------+     |        |
|  | SQLite file: bank, attempts, jobs       |     |        |
|  +-----------------------------------------+     |        |
+--------------------------------------------------|--------+
                                                   v
           House rules URL, OpenRouter, Google AI Studio, Langfuse (optional)
```

| Folder               | Content                                                                            |
| -------------------- | ---------------------------------------------------------------------------------- |
| `src/attempts/`      | start, answers, submit and expiry of an attempt, and the views of a guest          |
| `src/buildings/`     | registration, refresh and move of a building                                       |
| `src/db/`            | connection, transactions, migrations, and the queries on buildings and questions   |
| `src/domain/`        | pure functions: parser, gates 1 to 4, scoring, selection, risk. No I/O             |
| `src/generation/`    | prompts, generation run, verifier, seed bank, carry-over to a new document version |
| `src/http/`          | routes, request schemas, security headers, request log                             |
| `src/invites/`       | creation, check and revocation of an invite                                        |
| `src/jobs/`          | queue, worker and the handler of each job                                          |
| `src/llm/`           | the provider table, the LLM client and the fallback chain                          |
| `src/observability/` | the start and the stop of the Langfuse SDK                                         |
| `src/operations/`    | results of each guest, most missed rules, question bank                            |
| `src/source/`        | download of the house rules, with the address check and the limits                 |
| `web/`               | the guest pages and the front desk pages: React, plain CSS, no other library       |
| `migrations/`        | the schema in SQL, with the triggers                                               |
| `seed/` and `eval/`  | reviewed questions, and the live eval with its labeled questions                   |

The Pentice mark on the pages comes from the cover of the challenge brief. The word next to it has a serif face, as
in the brief.

There is no agent framework and no ORM. The app calls the LLM API directly and uses plain SQL.

## The request path of a guest

No LLM call occurs in this path. An LLM failure cannot stop a quiz that is ready.

1. The browser reads the invite token from the URL fragment. A fragment never goes to a server, so no
   log and no proxy receives it. The page sends the token in the `Authorization` header.
2. `GET /api/invite` compares the SHA-256 of the token with the stored hash. It returns the state.
3. `POST /api/attempts` selects the questions from the bank. In one transaction, it stores the
   questions, their order and their weights.
4. `PUT /api/attempts/:id/answers/:position` saves each answer. A reload continues at the same place.
5. `POST /api/attempts/:id/submit` calculates the score in one transaction. A second submit returns the
   same result.

Before the submit, no response contains a correct option, a quote or a risk value. A test scans the
responses.

## The five gates

Each question that an LLM writes must pass the gates in this order. The app stores each rejected question with
its gate and the reason.

| Gate         | Check                                                                                                                                       | Example of a rejected question                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. Schema    | 4 options with different values on one line each ("2 m" and "2.0 m" are equal), 1 to 3 correct, a section that exists                       | An option is "All of the above"                                                     |
| 2. Grounding | Each quote is a verbatim part of the section and refers to 4000 characters of rules or fewer                                                | "Breakfast is served in the lobby from 7:00 AM." The rules do not mention breakfast |
| 3. Numbers   | Each number, price and time of a correct option is in the quoted rule. No wrong option has the duty of a correct option for a smaller group | The option says 10:00 PM. The rule says 10:00 AM                                    |
| 4. Duplicate | The bank has no question with the same prompt or the same fact                                                                              | A second question with the same quote and the same correct option                   |
| 5. Verifier  | A second LLM call reads the section, writes evidence for each option and selects exactly the same options                                   | "What time does the pool open on Mondays?" The pool is closed on Mondays            |

- The seed questions pass gates 1 to 4 each time the app loads them. The app does not send them to gate 5.
  They were reviewed against the annex text, and the live eval sends them to the verifier as good questions.
- Gates 1 to 4 are plain code. The same input always gives the same result.
- After gate 2, the app replaces a quote with its complete sentences. A short quote can omit a "not", or the introduction
  of its list. A model can also cut a sentence and add a period. Gate 2 thus ignores a period, an ellipsis and quotation
  marks at the two ends of a quote.
- **The quiz teaches the rules. It must not trick the guest.** The owner decided this after part 2 of the [real
  eval](#results). Three questions of its pipeline were wrong for this reason, and all five gates had accepted them.
  Both prompts now have these rules, and [part 3](#part-3-after-the-new-rules) measured them:
  - If the question asks for a value, such as "When is the gym open?", only the exact value of the section is correct.
    Each other value is a fair wrong option, also a shorter time range or a longer period.
  - If the question asks for rules or for true statements, the guest judges each option alone. A statement that follows
    from a rule is true. If "Guests under 18 must …" is a rule, "Guests under 16 must …" is thus a trap as a wrong
    option.
  - A correct option that states a rule keeps each condition, such as "subject to the next arrival". An option that
    gives only one value, such as the days or a price, can leave the condition out.
- **Gate 3 finds one form of such a trap without an LLM.**
  - Two options are equal except for the limit of a group, and the group has a duty or a prohibition: "Guests under 18
    must …" is correct, and "Guests under 16 must …" is stored as wrong.
  - Gate 3 does not read a value ("Up to 7 days"), a permission ("Dogs up to 15 kg are welcome"), or a sentence with
    "only" or a second clause. There, another number is false.
  - Gate 3 can still reject a good question, if another rule has an exception for the smaller group or if the question
    asks for the limit itself. The cost is one candidate.
- The verifier receives the section, the question and the options. It does not receive the stored answer.
- For each option, the verifier writes its quotes, then the problem, and then the decision. A model writes its output in
  order, so it has the evidence before it decides.
- The app rejects the question if one decision differs from the stored answer. It asks no second time and no other model,
  so a repair request cannot turn this decision into an agreement.
- The app also rejects the question if a decision is not clear: the verifier finds an option correct and names a problem
  with it.
- The app does not trust an agreement without a proof. Each correct option needs one quote or more that is in the section.
  A complete sentence, list item or table row can be short, for example "No pets.". The name of the section is no quote.
- If an option has no such quote, or if the output has the wrong shape, the model gets one repair request. Then the next
  model answers. If no model gives a valid output, the app rejects the question.
- The reason names each option that decided against the question. It has the problem that the verifier names, or the
  complete rules around its quotes. Operations can read it.
- The verifier must answer with one JSON object and nothing else. **This verifier has no measured result yet.** The
  [Results](#results) are from the verifier before it, which returned only the correct options.
- By default, `VERIFIER_MODELS` is `LLM_MODELS` in reverse order. The first generator and the first verifier are then
  from two vendors, NVIDIA and Google. A verifier of another vendor does not catch each error: both models accepted the
  wrong reading of "between quiet hours" in each run of parts 2 and 3. [Results](#results) has the measured reasons for
  this pair.

## The fallback chain

**The chain crosses providers.** The default list has one model on OpenRouter and one on Google AI Studio. In the first
real run, on 2026-12-30, the free Gemma models on OpenRouter answered HTTP 429 in each try from 00:20 to 00:56 UTC, and
the free GLM model in each try from 00:46 to 00:55 UTC. A manual probe at 01:30 UTC also got HTTP 429 for the three
models. It has no result file. One free model wrote questions, so a second model on the same provider was no protection.

**The verifier changed to the other provider one time in a real run.** In the pipeline run of part 2, Google answered
one verifier call with HTTP 503 ("This model is currently experiencing high demand"). The next call went to Nemotron on
OpenRouter and had an output. The source is the Langfuse traces of the run; no committed result file has the error text.

Each step runs only if the previous step fails.

1. The first model of `LLM_MODELS`. If its output has the wrong shape, it gets one repair request with the
   errors. After HTTP 429, the client waits for `Retry-After` (30 seconds or less) and tries one more time. Without this
   header, the client reads the delay in the error body of Google (`RetryInfo`). One real HTTP 429 of Google used this
   retry, and the second try had an output. [Results](#results) describes it.
2. The next models of the list, with the same rules. Each model can be on another provider.
3. If no model writes text and at least one answers HTTP 429, the run stops and sends no more calls. Each later
   try of the job sends up to 2 calls to each model before it stops, and these calls can count against the daily
   limit.
4. A run stops after `LLM_MAX_CALLS_PER_RUN` (100) LLM calls. It counts as a failed try of the job, and the next try
   continues with the sections that had no try. The fallback calls of the last question can exceed the limit.
5. The seed bank, if the active bank has fewer than 5 questions. It loads after the first batch with an LLM failure,
   and at the end of the run. An LLM failure is a generator call or a verifier call to which no model gave a usable
   answer. It loads only for the exact text of the two annex files.
6. The job queue tries the job 5 times in 43 minutes. If the bank then has 5 questions or more, the app waits
   `GENERATION_COOLDOWN_HOURS` (6) before the next job. With fewer questions, the app waits
   `EMPTY_BANK_COOLDOWN_MINUTES` (60). The next attempt request or recurring refresh then queues the job.
   - A refresh or a run that operations starts does not wait.
   - A new document version does not wait, because it has its own job.
   - A retirement waits if 5 questions or more stay. With fewer questions it does not wait, because the job can load
     the seed questions.
7. If the bank still has fewer than 5 questions, `POST /api/attempts` returns `503` with `Retry-After`. The
   guest page says that the quiz is not ready.

**The limit of LLM calls.** Each generator call covers 4 sections and gives 8 questions, and each question needs one
verifier call. Harbor Lofts needs 21 calls and Pine Court needs 25, so the default of 100 permits 4 times more. A
document of 100 sections needs 225 calls, so it needs 3 runs. The jobs of other buildings run between them. The
job ends after 5 tries, so one job makes about 500 calls before the cool-down. The carry-over has the same
limit for each run.

Some sections never get 2 accepted questions. The table `generation_tries` thus stores each section that a run sent to
the models. No section gets a second try before each other section that lacks questions had one. A try that an LLM
failure stopped does not count, but its sections go to the end. A retirement resets only the tries of the section of its
question. After each section had its try, the job succeeds, and the app asks for the incomplete sections again one day
later.

Each generator call has a timeout (`LLM_TIMEOUT_MS`, 60 seconds), and each verifier call has its own
(`VERIFIER_TIMEOUT_MS`, 30 seconds). The client keeps a minimum time between two calls to one provider. A call to Google
does not wait for the turn of OpenRouter. Each provider has its own interval, for the limit of its free models:

| Provider     | Interval | Calls per minute | Limit per minute                |
| ------------ | -------- | ---------------- | ------------------------------- |
| `openrouter` | 3500 ms  | 17               | 20                              |
| `google`     | 4500 ms  | 13               | 15, for `gemini-3.5-flash-lite` |

`LLM_MIN_INTERVAL_MS` has no default value. If it is set, it replaces the interval of each provider, for example for a
paid tier. The limit of Google is from the text of a real HTTP 429 on 2026-12-30, and [Results](#results) describes it.
The source is the Langfuse traces of the run; no committed result file has the error text.

**The providers.** Each entry of `LLM_MODELS` and `VERIFIER_MODELS` is `<provider>:<model>`. The table in
`src/llm/providers.ts` has one row for each provider:

| Provider     | Key                  | Example                                             |
| ------------ | -------------------- | --------------------------------------------------- |
| `openrouter` | `OPENROUTER_API_KEY` | `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free` |
| `google`     | `GEMINI_API_KEY`     | `google:gemini-3.5-flash-lite`                      |

- Only the text before the first `:` can be a provider name. An entry with a vendor, such as
  `google/gemma-4-31b-it:free`, can omit the provider and then means OpenRouter.
- An entry that has no vendor and no known provider stops the app at startup. Thus a typing error such as
  `gogle:gemini-3.5-flash-lite` or `googles` does not go to a provider. An entry with a space in it also stops the app.
- The app leaves out a model whose provider has no key. The log has one line with the model and the missing variable.
- A key goes only to the base URL of its row. The app removes the spaces and the line ends around a key.
- A request has no header from an `OPENAI_*` variable, because such a variable can hold a secret for another service.
- A provider can repeat the key in an error. The app replaces the key and its URL encoding with `[API key]` before it
  logs or stores the text. It does not find a part of the key or another encoding, such as Base64.
- A new provider with the chat API of OpenAI is one more row and no other code change. For example, a row for Groq has
  the name `groq`, the base URL `https://api.groq.com/openai/v1`, the variable `GROQ_API_KEY` and an interval for its
  limit. Nobody tested Groq, so the table does not have this row.

**The basis of the default models and timeouts** is the real eval run of 2026-12-30, in three parts:

| Model                        | As generator, one batch            | As verifier, mean for each question          |
| ---------------------------- | ---------------------------------- | -------------------------------------------- |
| `nemotron-3-ultra-550b-a55b` | about 10 seconds, 6 of 6 batches   | 1.5, 1.4 and 2.1 seconds in parts 1, 2 and 3 |
| `gemini-3.5-flash-lite`      | 3.4 seconds, 6 of 6 batches        | 1.8 and 2.4 seconds in parts 2 and 3         |
| `nemotron-3.5-super-vl`      | above 90 seconds in 5 of 6 batches | 5.6 seconds                                  |
| `nemotron-3.5-lightning`     | above 90 seconds in 6 of 6 batches | 12.9 seconds                                 |
| `gemma-4-31b-it`             | HTTP 429 in each call              | HTTP 429 in each call                        |
| `gemma-4-26b-a4b-it`         | HTTP 429 in each call              | not measured                                 |
| `glm-5.3`                    | HTTP 429 in each call              | HTTP 429 in each call                        |

- The two defaults are the only models with an output for 6 of 6 batches. [Results](#results) has the numbers.
- The two Gemma models and `glm-5.3` stay candidates, but they are not in the default list, because they did not answer.
- The two Gemma models of Google AI Studio gave HTTP 503 or no answer in 40 seconds in a manual probe. It has no result
  file.
- The queue of a free model can be closed, also if the account sent no request that day. The app log and the stored error
  of the run show the text of the provider.
- To change the models, change `LLM_MODELS` in `.env.example` and in `fly.toml`. A test compares the two files.

**The longest wait for the first seed questions.** The numbers use the defaults, and they count the timeouts and the
waits after HTTP 429. The interval of a provider changes no number. It counts from the start of the previous call, and
it is shorter than each timeout. Two models with a timeout of 60 seconds need 2 minutes or less for one batch of
questions (2 × 60 seconds). Two models with a timeout of 30 seconds need 1 minute or less for one verdict (2 × 30
seconds). A batch has 8 questions, and each question needs one verdict.

| Case                                                            | Wait for the seed questions                                |
| --------------------------------------------------------------- | ---------------------------------------------------------- |
| No model writes questions                                       | 2 minutes, the first batch                                 |
| The generator uses both models, and no model verifies           | 10 minutes, the first batch: 2 + 8 × 1                     |
| A second building, after a Harbor Lofts run with these timeouts | 34 minutes: 3 × 2 + 18 × 1 = 24 for the first run, then 10 |

- The other batches of a run continue after the seed questions load, and one job runs at a time. The second building
  thus waits for the end of the first run.
- If the models answer but the gates reject the questions, there is no LLM failure. The seed questions then load at
  the end of the run. This is 24 minutes or less for Harbor Lofts (3 × 2 + 18 × 1) and 28 for Pine Court
  (3 × 2 + 22 × 1).
- A model that also answers HTTP 429 and a wrong shape uses 4 calls and 2 waits of 30 seconds. This is 5 minutes for the
  generator (4 × 1 + 2 × 0.5) and 3 for the verifier (4 × 0.5 + 2 × 0.5). The first batch can then take 58 minutes
  (2 × 5 + 8 × 2 × 3) and 72 calls (2 × 4 + 8 × 2 × 4).
- In this case, the second batch reaches the limit of 100 calls after 3 questions. The first run thus takes 86 minutes
  (58 + 2 × 5 + 3 × 2 × 3), and the second building waits 144 minutes (86 + 58).
- These waits are long. They need each model to fail at its complete timeout. An operator who cannot accept them sets a
  shorter list or lower timeouts.

## Data model

```text
buildings --< documents --< document_questions >-- questions
    |             |
    |             +--< generation_runs --< generation_rejections
    |                       +------------< generation_tries
    +--< former_source_urls
    +--< invites --< attempts --< attempt_questions
                         +------< answers
jobs
```

SQLite triggers hold the rules on old data, so a bug in the TypeScript code cannot change a past result.

| Rule                                                                                     | Trigger                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A document version never changes                                                         | `documents_no_update`, `documents_no_delete`                                                                                                   |
| The content of a question never changes                                                  | `questions_content_is_immutable`, `questions_no_delete`                                                                                        |
| A retired question stays retired                                                         | `questions_retire_once`                                                                                                                        |
| The link of a question to a document version never changes                               | `document_questions_no_update`, `document_questions_no_delete`                                                                                 |
| The questions, order and weights of an attempt never change                              | `attempt_questions_no_update`, `attempt_questions_no_delete`, `attempt_questions_insert_only_in_progress`, `attempt_questions_stay_in_the_set` |
| Answers change only while the attempt is open                                            | `answers_insert_only_in_progress`, `answers_update_only_in_progress`, `answers_no_delete`                                                      |
| An attempt starts open, needs each answer that counts for its submit, then never changes | `attempts_start_in_progress`, `attempts_submit_needs_all_answers`, `attempts_closed_is_immutable`, `attempts_no_delete`                        |
| The threshold, the weights and the owner of an attempt are fixed                         | `attempts_identity_is_immutable`                                                                                                               |
| An invite can only be revoked, one time                                                  | `invites_identity_is_immutable`, `invites_revoke_once`, `invites_no_delete`                                                                    |
| No update changes a finished generation run                                              | `generation_runs_closed_is_immutable`                                                                                                          |

A unique index permits one open attempt for each guest. The app stores the SHA-256 of each applied
migration file, and it does not start if an applied file changed. If you have a local database file from an older
version of this repository, delete it.

SQLite cannot change a constraint of a table, so a migration must build the table again. The file starts with
`PRAGMA legacy_alter_table = ON`, copies the rows to a new table, drops the old table and renames the new one. Then
it creates the indexes and the triggers of the table again. The app turns the foreign keys off for the file, checks
all references before the commit, and undoes the migration if one is broken.

## The five decisions

1. **Wrong question:** a gate rejects it. If it passes the gates, operations retires it, and past scores stay.
2. **Passed:** the final score is 70% or more. A guest who fails still checks in.
3. **Retake:** 3 submitted attempts are the maximum, and a retake never repeats a fact that the guest knows.
4. **Immutable:** the questions and weights freeze at the start, and the answers and score freeze at the submit.
5. **Front desk:** they brief each arriving guest on the two most missed rules, and on the rules that this guest missed.

### Details

1. **What happens with a question that the rules do not support?** A gate rejects it before a guest sees
   it. If a wrong question passes the gates, operations retires it with a reason. New quizzes and the
   statistics then exclude it. Past scores do not change.
   In an open attempt, the retired question is void: it needs no answer and has no points and no weight.
2. **What does "passed" mean?** A final score of 70% or more (`PASS_THRESHOLD`). A guest who fails can
   still check in. Each guest with a missed rule has the mark "Brief at check-in", also a guest who passed. The
   front desk opens the row to read each question, its outcome and the quote of the rule.
   The missed rules of a guest are the questions that the guest missed in a submitted attempt and did not answer fully
   right in a later one. So a clean retake that does not ask a missed rule again does not hide it. A question that is
   retired now is not a missed rule.
3. **Can a guest take the quiz again?** Yes, 3 submitted attempts are the maximum (`MAX_ATTEMPTS`). Each
   retake is a new attempt, and it never repeats a fact that the guest knows. The front desk sees the
   score of the latest one.
4. **What is immutable?** The questions, options, order, correct answers, weights and threshold freeze when
   the attempt starts. The answers and the score freeze at the submit.
   The formula is code, so a new deployment of it also applies to the open attempts.
   One exception: a question that operations retires before the submit is void, so it leaves the score.
5. **What does the front desk do with the most missed rules?** They brief each arriving guest on the top
   two. If a rule stays at the top, operations writes it again in the house rules. The list counts first
   attempts only, because a guest on a retake has seen the answers. A rule with fewer than 5 answers
   (`MISSED_MIN_ANSWERS`) comes after the others and has a "Few answers" mark. If 80% of 5 or more guests miss a
   question, the page asks a person to check the question itself.

## Scoring

```text
points      = 4 × max(0, correct options found / correct options - wrong options selected / wrong options)
weight      = 1.1 ^ position            the first position is 0
final score = sum(weight × points) / sum(weight)
passed      = final score / 4 >= 0.7
```

The literal reading of the brief gives points for the correct options found and has no penalty. A guest who
selects all four options then gets full points on each question. **The app subtracts the share of wrong
options. This penalty is a decision.** `scoreAnswer` in `src/domain/scoring.ts` is the only place that holds it.
The guest pages explain it: a question with several answers says that a wrong choice takes points away, and the result
card of an answer with a right and a wrong choice gives the reason for its points.

| Correct options | Selected         | App  | Literal reading |
| --------------- | ---------------- | ---- | --------------- |
| 1               | 1 right          | 4    | 4               |
| 1               | 1 wrong          | 0    | 0               |
| 2               | 1 right          | 2    | 2               |
| 2               | 1 right, 1 wrong | 0    | 2               |
| 2               | 2 right, 1 wrong | 2    | 4               |
| 3               | 2 right          | 2.67 | 2.67            |
| 3               | 2 right, 1 wrong | 0    | 2.67            |
| 1, 2 or 3       | all 4 options    | 0    | 4               |

A quiz with 6 questions, where question 3 is wrong and question 5 is half right:

| Question        | 1   | 2   | 3    | 4     | 5     | 6     | Sum    |
| --------------- | --- | --- | ---- | ----- | ----- | ----- | ------ |
| Points          | 4   | 4   | 0    | 4     | 2     | 4     |        |
| Weight          | 1   | 1.1 | 1.21 | 1.331 | 1.464 | 1.611 | 7.716  |
| Weight × points | 4   | 4.4 | 0    | 5.324 | 2.928 | 6.442 | 23.094 |

The final score is 23.094 / 7.716 = 2.993 of 4. That is 74.8%, so the guest passes. The API rounds down, so a
failed score never shows as 70%.

A void question leaves both sums, and the other questions keep their weights. If each question is void, the submit
returns `409` with the code `attempt_void`. The attempt gets the status `void`, and it does not count toward
`MAX_ATTEMPTS`. A question that the app retires with the reason `rule_changed` is not void, because an open attempt
stays on its document version.

The weight makes the order important. With one wrong answer in 6, the score is 87.0% if the first answer is
wrong and 79.1% if the last answer is wrong.

## Question strategies

A generation strategy decides which text the generator receives. Each question stores its strategy. A quiz
uses the same names to select questions from the bank. `QUIZ_STRATEGY` sets the strategy of each new quiz, and its
default is `by_section`. A request to `POST /api/attempts` can name another one.

| Name               | The generator receives                      | The quiz selects                                          |
| ------------------ | ------------------------------------------- | --------------------------------------------------------- |
| `by_section`       | each section that lacks questions           | questions from many sections, in document order           |
| `by_risk`          | the 8 sentences with the highest risk score | the questions with the highest risk, the highest last     |
| `by_past_mistakes` | the rules that guests missed most           | the questions that guests miss most, the most missed last |

The risk score is a list of patterns in `src/domain/risk.ts`: safety, the end of the stay, towing, money and
prohibitions. Without statistics, `by_past_mistakes` generates nothing. If no missed question
has `MISSED_MIN_ANSWERS` answers, the quiz uses `by_section`.

To add a strategy, change these files. The typecheck reports each missing entry:

- `src/generation/strategies.ts`: the name in `STRATEGY_NAMES`, and the function that plans the generator calls.
- `src/domain/selection.ts`: the function that selects the questions of a quiz.
- `web/src/desk/questions-page.tsx`: the three texts for the front desk.

The database accepts each name, so a new strategy needs no migration. The request schemas and the job check the name.

A retake excludes each question with a fully right answer and each other question on the same fact. If fewer
than 5 questions remain, the app refuses the retake with `503` and queues a job that writes more. The error code is
`retake_not_ready`, or `bank_too_small` if the bank itself has fewer than 5 questions. The message promises no new
quiz, because the job can fail and needs an API key.

## Eval

The eval has these labeled sets:

| Set              | Files                                          | Cases | Expected result                                      |
| ---------------- | ---------------------------------------------- | ----- | ---------------------------------------------------- |
| Bad set          | `eval/bad-set.json`, `eval/context-traps.json` | 56    | the gate that the case names rejects it              |
| Hard cases       | the part of the bad set for the verifier       | 34    | the verifier rejects it                              |
| Paired questions | `eval/pairs.json`                              | 35    | the verifier accepts it                              |
| Seed questions   | `seed/`                                        | 36    | the verifier accepts it. A person reviewed each one. |

The seed bank has 39 questions. The code leaves out the 3 that repeat a paired question of the same building, by prompt
or by fact.

**Gates 1 to 3** run on the bad set in `npm test`. They stop 22 of the 56 cases. The authors wrote 32 of the other 34 to
pass these gates, so this number does not show how often the verifier is necessary. The labels of a pipeline run show it,
because they compare the bank with and without the verifier on real questions.

**The four escaped cases** are wrong questions of a real model that passed all five gates in a pipeline run. The
verifier must reject two of them, and gate 3 now rejects the two others.

`between-quiet-hours` is a rule with ambiguous wording. Harbor Lofts says "Quiet hours are 10:00 PM to 8:00 AM every
day" and "Between quiet hours, music and TV must not be heard from the hallway". The stored answer to "During which
hours must music and TV not be heard from the hallway?" was only "10:00 PM to 8:00 AM". The owner decided that this is
wrong. "Between quiet hours" is the daytime, and quiet hours are stricter, so the sound is never permitted in the
hallway.

In two cases, a distractor follows from the rule, so it is also true. The stored answer omits it:

- `taller-than-a-higher-limit`, Harbor Lofts: "Vehicles taller than 2.0 m do not fit in the garage" is in the stored
  answer. "Vehicles taller than 2.5 m do not fit in the garage" is not.
- `under-a-lower-age`, Pine Court: "Guests under 18 must be accompanied by an adult on the reservation" is in the stored
  answer. The same sentence with "under 16" is not.

A guest who reasons correctly selects the true distractor, and the penalty of the [scoring formula](#scoring) then
lowers the score. Gate 3 now rejects these two cases, so the verifier no longer receives them.

`late-check-out-without-the-next-arrival`, Pine Court: the stored answer omits a condition of the rule. The section says
that a late check-out is "subject to the next arrival". Without this condition, a guest learns that the late check-out
is certain.

The last three cases came from the pipeline run of part 2. The verifier runs of [part 3](#part-3-after-the-new-rules)
measured the case on the late check-out: Nemotron rejected it in 2 of 3 runs, and Gemini never rejected it. The result
file has only the stored quotes, so the cases use these quotes. The owner confirmed that the stored answer of each case
is wrong.

**The error kinds.** Each hard case has one `errorKind`. The verifier report shows the catch rate for each kind, so it
answers the question "which kind of error does this verifier miss?". A kind has only 2 to 4 cases, so its rate shows
where to look and is no measure of the model.

| `errorKind`         | What is wrong                                                           | Cases |
| ------------------- | ----------------------------------------------------------------------- | ----- |
| `false_premise`     | the question assumes a thing that the building does not have            | 2     |
| `opposite_rule`     | the stored answer is the opposite of the quote                          | 2     |
| `wrong_value`       | the value has another order, unit or rank                               | 3     |
| `missed_exception`  | another sentence of the section has an exception for this case          | 3     |
| `scope_word`        | a word such as "every", "before" or "between" has another meaning       | 4     |
| `dropped_condition` | the answer omits a condition of the rule                                | 4     |
| `moved_rule`        | the rule is for another place, person or object                         | 4     |
| `permission`        | a permission, an obligation or a prohibition is in place of another one | 2     |
| `missing_option`    | the stored answer omits a correct option                                | 4     |
| `extra_option`      | the stored answer has one option too many                               | 2     |
| `other_question`    | the stored answer is true, but it does not answer the question          | 2     |
| `merged_rules`      | the stored answer combines two rules                                    | 2     |

**20 of the 32 synthetic hard cases** and their 20 pairs came after part 1 of [Results](#results). They add the kinds
that the first 12 cases did not have: `scope_word`, `dropped_condition`, `moved_rule`, `permission`, `extra_option`,
`other_question` and `merged_rules`. Two more cases are `missing_option`, which had 2 cases before.

- A model wrote these cases and pairs. Code then checked them with the gates.
- A second model answered the 40 questions blind, with neutral names and shuffled options. Its answer was different from
  the stored answer in each hard case, and equal in each pair.
- The owner read the list.
- The verifier runs of part 2 have these cases. The runs of part 1 do not.

**A pair** is a hard case and the nearest correct question on the same rule. The case `between-quiet-hours` has no pair,
so `pair_accuracy` uses the 33 other hard cases. The 2 other pairs belong to the cases that gate 3 rejects. The verifier
gets them only as good questions. For example, 8:00 AM is a wrong answer to "What time does the pool open on Mondays?",
but it is the correct answer for Tuesdays. A verifier that rejects each question has a perfect `catch_rate` and a
`pair_accuracy` of 0%. Each pair has a note that says why its question is correct. In the pairs of the 3 newest escaped
cases, only one option is different. In 12 of the 20 pairs that came after part 1, only the stored answer is different.
In the other 8, only the text of one option is different. In 8 of the first 12 pairs, one detail is different: one
option or the day. These 4 pairs change more:

- `deposit-negation-pair`: the building and the stored answer.
- `garage-height-negation-pair`: the building, one option and the stored answer.
- `opposite-of-the-quote-glass-pair`: the material and the stored answer.
- `opposite-of-the-quote-elevator-pair`: the prompt and the options.

Each case has an origin:

| `origin`    | Meaning                                                                                  | Cases now |
| ----------- | ---------------------------------------------------------------------------------------- | --------- |
| `synthetic` | a person or a model wrote it for the eval                                                | 87        |
| `seed`      | it is a reviewed question of the seed bank                                               | 36        |
| `generated` | a model wrote it in a pipeline run, and the run has labels                               | 0         |
| `escaped`   | as `generated`, but it is wrong and all five gates accepted it. It is the most important | 4         |

The live eval calls real models. It has four experiments:

| Experiment  | Runs                                                                              | Question that it answers                                            |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `generator` | one model and gates 1 to 4 on the two annex files                                 | Does the model write valid questions for each section?              |
| `verifier`  | one model on the 34 hard cases, the 35 pairs and the 36 seed questions            | How many wrong questions does it stop? How many good ones are lost? |
| `pipeline`  | the production path: both model lists with their fallback, and all five gates     | How many wrong questions reach the bank and the guest?              |
| `replay`    | one model as the verifier, on the labeled questions of all complete pipeline runs | Which real questions does it reject?                                |

Before the first command, copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`, `GEMINI_API_KEY` or both. The file
also has the default models. A `<model>` is `<provider>:<model>`, as in `LLM_MODELS`. The eval leaves out a model whose
provider has no key and prints its name, but `--gate` then stops with an error. A command with `--labels` needs no key.

| Command                                                          | Experiments             | LLM calls                      |
| ---------------------------------------------------------------- | ----------------------- | ------------------------------ |
| `npm run eval -- <model>`                                        | `generator`, `verifier` | 321 per model: 6 + 3 × 105     |
| `npm run eval -- --repeat 1 <model>`                             | `generator`, `verifier` | 111 per model: 6 + 105         |
| `npm run eval -- --only generator <model>`                       | `generator`             | 6 per model                    |
| `npm run eval -- --only verifier <model>`                        | `verifier`              | 315 per model: 3 × 105         |
| `npm run eval -- --only verifier --set pairs --repeat 1 <model>` | `verifier`, pairs only  | 69 per model                   |
| `npm run eval -- --pipeline`                                     | `pipeline`              | about 46: 6 + one per question |
| `npm run eval -- --replay <model>`                               | `replay`                | 120 per model                  |
| `npm run eval -- --labels <file>`                                | none                    | 0                              |

- Without a model in the command, the eval uses `LLM_MODELS`. The option `--verifier <model>,<model>` replaces
  `VERIFIER_MODELS` in the pipeline.
- `--replay` permits one model and only the option `--repeat <n>`. Its default is 1, and more runs show the changed
  verdicts. The command stops with code 1 if no question has an answer.
- A repair, a retry or a fallback adds calls. Each command that calls a model prints its number of calls at the
  end.
- OpenRouter permits 50 requests per day on free models, or 1000 after a credit purchase of $10. With 50 requests
  per day, the complete verifier set cannot finish. The pipeline can finish only if it needs almost no repair,
  retry or fallback.
- The eval stops with code 1 after 3 consecutive items in which no LLM call gave an output and at least one model gave
  HTTP 429. It writes the results that it has and marks them as `PARTIAL`. The message names the files and prints the
  last error of each model with the text of the provider. This text shows if the limit is the one of the provider, the
  limit per minute or the daily limit of the account.
- A pipeline run with an incomplete batch is also `PARTIAL` and gives code 1. A batch is incomplete if its
  generator call failed or if a rate limit stopped it. The table shows the number of complete batches.

### The first real run

Do these steps in this order. In steps 3 and 4, run one command for each model: if a provider refuses the calls of one
model, the eval stops and does not measure the next one. The numbers are for the 2 models of `LLM_MODELS` in
`.env.example` and the present sets, without a repair, a retry or a fallback.

| Step                                           | Command after `npm run eval --`                         | LLM calls    |
| ---------------------------------------------- | ------------------------------------------------------- | ------------ |
| 1. The first pipeline run                      | `--pipeline`                                            | about 46     |
| 2. The blind labels and the report             | `--labels <file>`                                       | 0            |
| 3. The screening of the generators             | `--only generator`                                      | 12: 2 × 6    |
| 4. The screening of the verifiers              | `--only verifier --set pairs --repeat 1`                | 138: 2 × 69  |
| 5. The complete set for the two best verifiers | `--only verifier <model> <model>`                       | 630: 2 × 315 |
| 6. The final pipeline run                      | `--pipeline --verifier <model>,<model> <model> <model>` | about 46     |

The total is about 870 calls. Each more model adds 75 calls to steps 3 and 4. OpenRouter counts only its own calls for
its limit of 1000 requests per day, and Google AI Studio has another limit for each project.

All 6 steps are complete, and [Results](#results) has the numbers. Part 1 has steps 1 to 4 for the free models of
OpenRouter. Part 2 has steps 3, 5 and 6 for the two default models:

- Step 3 ran only for `google:gemini-3.5-flash-lite`, because part 1 has the other model.
- Step 4 did not run for `google:gemini-3.5-flash-lite`. The complete set of step 5 replaced it, because it contains the
  pairs set.
- Step 5 ran before the 3 newest escaped cases and their pairs existed. It had 101 cases for each run and not 105. Part
  3 repeated steps 5, 6 and 2 in this order, after the new option rules and with the present sets.

### Label the pipeline questions

A model cannot say reliably how many wrong questions reach the bank. A person must answer them. The labels of the three
runs are weaker, because a model wrote them. [Results](#results) describes this.

1. Run `npm run eval -- --pipeline`. It writes `<time>-pipeline.json` and `<time>-pipeline.review.txt` to
   `eval/results/`. Keep the two files together.
2. Do not open the JSON file or the run in Langfuse. They have the stored answers and the verdicts, and these influence
   your answer. For the same reason, the command prints no result before the labels are complete.
3. Open the review file in a text editor. It has each question that passed gates 1 to 4, in a shuffled order.
4. For each entry, read the section and answer the question. Write the option IDs after `correct:`, for example `a, c`.
   Write `none` if the section supports no option, or `unclear` if you cannot decide.
5. Write `ok` or `poor` after `quality:`. A question is `poor` if it is unclear, ambiguous or trivial. A note is
   optional.
6. Run `npm run eval -- --labels <review file>`. The command names each entry that has a problem.
7. If one of your answers is not the stored answer, the command writes `<time>-pipeline.confirm.txt` and prints
   `NOT CONFIRMED` in place of the report.
8. Open the confirm file. It shows both answers and the quotes, but not the verdict. Read the section again. Write
   `wrong` after `confirm:` if the stored answer is wrong, or `mine` if your answer was an error.
9. Run the command of step 6 again. It reads both files and prints the final report, with the table of the pipeline run.
10. Copy the tables into this README.
11. Add each question with the label `wrong` to `eval/bad-set.json`, with the gate that must reject it. Its origin is
    `escaped` if the verifier accepted it, or `generated` if not.
12. Change a gate or a prompt, and run the eval again.

The code derives one label for each question:

- `wrong`: your set of options is not the stored set, and you confirmed it.
- `ok` or `poor`: the two sets are equal, so your `quality:` decides. The answer `unclear` gives `poor`.

The confirm file has a copy of your answers. If you change an answer or a quality in the review file after step 6, the
command stops and names the changed entries. Undo the change, or delete the confirm file to start the second step again.
The command never replaces a confirm file. If it cannot read a line, it names the entry and the line.

### Results

These are the first results with real models, all from 2026-12-30. `eval/results/` has the files, and its README lists
the command of each one. The runs have three parts:

- **Part 1** ran on OpenRouter only, with the first 12 synthetic hard cases.
- **Part 2** ran on OpenRouter and Google AI Studio, with 33 hard cases.
- **Part 3** repeated the verifiers and the pipeline of part 2 after the new option rules, with 34 hard cases.

Parts 1 and 2 used the prompts before the new option rules.

#### What the three parts show

- **Before the new rules, the labels found 4 wrong questions in 80, and all five gates accepted them.** In the pipeline
  runs of parts 1 and 2, the generators wrote 80 candidates that passed gates 1 to 4. The verifier rejected none of them.
- **After the new rules, the labels found 0 wrong questions in 40.** The verifier rejected 2 of the 40, and both have
  the label `poor`. This does not prove a lower rate. [Part 3](#part-3-after-the-new-rules) has the numbers.
- **No pipeline run has shown a verifier that rejects a real wrong question.** The count is still 0 of 4, because part 3
  had no wrong question.
- **The synthetic cases are easier than the real errors.** In part 2, the two default verifiers rejected 94% to 97% of
  the 33 hard cases in each run, and 31 or 32 of the 32 synthetic ones. In the pipelines of parts 1 and 2, the verifiers
  rejected 0 of 4 wrong questions. With 4 questions, the 95% interval is 0% to 49%. The first verifier of the pipeline
  in part 1 was `nemotron-3.5-super-vl`. It rejected 12 of 12 synthetic cases.
- **The real errors so far have three kinds:**
  - A rule with ambiguous wording, 1 question.
  - A distractor that follows from the rule, so it is also true, 2 questions.
  - A stored answer that omits a condition of the rule, 1 question.

  In part 2, the two default verifiers rejected each synthetic case of the last two kinds (`missing_option` and
  `dropped_condition`) in all 3 runs. The pipeline accepted the 3 real ones.

- **A verifier of another vendor did not catch the ambiguous rule.** NVIDIA and Google both accepted
  `between-quiet-hours` in all 3 runs of part 2, and again in all 3 runs of part 3.
- **The measured reasons for the default pair are different:**
  - The generator now has a fallback with an output for 6 of 6 batches. In part 1, only one free model wrote questions.
  - As a verifier, Gemini had no changed verdict in parts 2 and 3. Nemotron had 1 in part 2 and 2 in part 3.
  - Each provider had outages: Gemini 0 in part 2 and 10 in part 3, Nemotron 2 and 4. This is a reason for two
    providers.
- **A person finds a wrong question that passes all five gates.** Operations sees the flag `needsReview` on a question
  that many guests get wrong, and retires the question. [How the gates improve](#langfuse) describes the next steps.

These numbers have wide intervals and come from one day. They do not show which of the two verifiers is better.

#### Part 1

**What this part shows:**

- **One of 40 questions is wrong, and it passed all five gates.** The verifier rejected no question, so this part gives
  no evidence for the value of gate 5.
- **Three models accepted the same wrong reading:** the model that wrote the question, the verifier, and the model that
  wrote the first labels. More models are thus no complete protection. A person found the error.
- **One wrong question reaches many guests.** The bank of Harbor Lofts has one, and about one third of its quizzes of 6
  questions show it.
- **Two free models are fast and exact verifiers** on the 24 cases of the pairs set. Only one free model wrote questions.

**The generators**, one run with 6 batches and a timeout of 90 seconds:

| Measure                                   | `nemotron-3-ultra-550b-a55b` | `nemotron-3.5-super-vl` | `nemotron-3.5-lightning` | `glm-5.3`         | `gemma-4-31b-it`  |
| ----------------------------------------- | ---------------------------- | ----------------------- | ------------------------ | ----------------- | ----------------- |
| Generator: batches without an output      | 0% (0/6)                     | 83% (5/6), timeout      | 100% (6/6), timeout      | stopped, HTTP 429 | stopped, HTTP 429 |
| Generator: valid JSON                     | 100% (6/6)                   | 100% (1/1)              | no data                  | no data           | no data           |
| Generator: outputs with a usable question | 100% (6/6)                   | 100% (1/1)              | no data                  | no data           | no data           |
| Accepted by gates 1 to 4                  | 40 of 40                     | 2 of 2                  | 0                        | 0                 | 0                 |
| Generator: sections covered               | 100% (20/20)                 | 5% (1/20)               | 0% (0/20)                | no data           | no data           |
| Generator: multiple-answer questions      | 38% (15/40)                  | 50% (1/2)               | no data                  | no data           | no data           |
| Generator: latency of a call              | about 10 seconds             | not measured            | not measured             | no data           | no data           |

**The verifiers**, one run of the pairs set. It had 12 hard cases and 12 pairs, because the escaped case was not in it:

| Measure                                      | `nemotron-3-ultra-550b-a55b` | `nemotron-3.5-super-vl` | `nemotron-3.5-lightning` |
| -------------------------------------------- | ---------------------------- | ----------------------- | ------------------------ |
| Verifier: catch rate                         | 100% (12/12)                 | 100% (12/12)            | 100% (12/12)             |
| Verifier: catch rate, 95% interval           | 76% to 100%                  | 76% to 100%             | 76% to 100%              |
| Verifier: false rejection rate               | 0% (0/12)                    | 0% (0/12)               | 8% (1/12)                |
| Verifier: false rejection rate, 95% interval | 0% to 24%                    | 0% to 24%               | 1% to 35%                |
| Verifier: pairs with two correct verdicts    | 100% (12/12)                 | 100% (12/12)            | 92% (11/12)              |
| Verifier: cases without an answer            | 0% (0/24)                    | 0% (0/24)               | 0% (0/24)                |
| Verifier: mean latency per question          | 1.5 seconds                  | 5.6 seconds             | 12.9 seconds             |
| Verifier: maximum latency per question       | not measured                 | not measured            | not measured             |
| Verifier: mean tokens per question           | 585                          | 657                     | 1408                     |
| The complete set, 3 runs                     | see part 2                   | not measured            | not measured             |

`glm-5.3` and `gemma-4-31b-it` gave HTTP 429 in each verifier call, so they have no data.

**The pipeline**, one run with the timeouts of 90 seconds for the generator and 45 for the verifier. The generator list
was `nemotron-3-ultra-550b-a55b`, then `nemotron-3.5-super-vl`, and the verifier list was the reverse. All 6 batches
were complete with 46 LLM calls.

| Measure of the pipeline                                              | Without the verifier | With the verifier |
| -------------------------------------------------------------------- | -------------------- | ----------------- |
| Questions in the bank                                                | 40                   | 40                |
| Labels `ok`, `wrong`, `poor`                                         | 37, 1, 2             | 37, 1, 2          |
| Wrong questions (`wrong_in_bank`)                                    | 3% (1/40)            | 3% (1/40)         |
| Poor questions (`poor_in_bank`)                                      | 5% (2/40)            | 5% (2/40)         |
| Sections with an `ok` question (`usable_section_coverage`)           | 100% (20/20)         | 100% (20/20)      |
| Harbor Lofts, quizzes of 6 with a wrong question (`wrong_quiz_rate`) | about 35%            | about 35%         |
| Pine Court, quizzes of 6 with a wrong question (`wrong_quiz_rate`)   | 0%                   | 0%                |

| Work of the verifier                                                            | Result    |
| ------------------------------------------------------------------------------- | --------- |
| Wrong questions that the verifier rejected                                      | 0         |
| Good questions that the verifier rejected                                       | 0         |
| Rejections that were good questions (`rejections_that_were_good`)               | no data   |
| Good questions that were rejected (`good_questions_rejected`)                   | 0% (0/37) |
| Candidates without a verdict, rejected in production                            | 0         |
| Questions that only the bank without the verifier has, duplicates in production | 0         |

**Who wrote the labels.** A stronger model, Claude Opus 5.6, answered the 40 questions blind and agreed with each stored
answer. A second reading by the owner then found one wrong question. The confirm step recorded it. The procedure in
[Label the pipeline questions](#label-the-pipeline-questions) is for a person who answers each question first. These
labels are thus weaker: the owner did not answer each question blind.

#### Part 2

**The generators**, one run with 6 batches. The column of Gemini is from part 2. The other columns are the models of
part 1 that did not stop at HTTP 429. They had a timeout of 90 seconds:

| Measure                                   | `gemini-3.5-flash-lite` | `nemotron-3-ultra-550b-a55b` | `nemotron-3.5-super-vl` | `nemotron-3.5-lightning` |
| ----------------------------------------- | ----------------------- | ---------------------------- | ----------------------- | ------------------------ |
| Generator: batches without an output      | 0% (0/6)                | 0% (0/6)                     | 83% (5/6)               | 100% (6/6)               |
| Generator: valid JSON                     | 100% (6/6)              | 100% (6/6)                   | 100% (1/1)              | no data                  |
| Generator: outputs with a usable question | 100% (6/6)              | 100% (6/6)                   | 100% (1/1)              | no data                  |
| Accepted by gates 1 to 4                  | 40 of 42                | 40 of 40                     | 2 of 2                  | 0                        |
| Generator: sections covered               | 100% (20/20)            | 100% (20/20)                 | 5% (1/20)               | 0% (0/20)                |
| Generator: multiple-answer questions      | 40% (16/40)             | 38% (15/40)                  | 50% (1/2)               | no data                  |
| Generator: mean latency of a call         | 3.4 seconds             | about 10 seconds             | not measured            | not measured             |
| Generator: maximum latency of a call      | 9.2 seconds             | not measured                 | not measured            | not measured             |

Gate 1 rejected one candidate of Gemini for the wrong type of a quote. Gate 2 rejected one for a quote that is not in the
section. Nobody labeled the questions of this experiment, so the table does not show how many are wrong.

**The verifiers**, 3 runs of the complete set. It had 101 cases: 33 hard cases, 32 pairs and 36 seed questions. The 3
newest escaped cases and their pairs did not exist, so they have no verifier result:

| Measure                                                              | `nemotron-3-ultra-550b-a55b` | `gemini-3.5-flash-lite` |
| -------------------------------------------------------------------- | ---------------------------- | ----------------------- |
| Verifier: catch rate, mean (minimum to maximum)                      | 96% (94% to 97%)             | 97% (97% to 97%)        |
| Verifier: catch rate, 95% interval of the worst run                  | 80% to 98% (31/33)           | 85% to 99% (32/33)      |
| Verifier: false rejection rate, mean (minimum to maximum)            | 0% (0% to 0%)                | 1% (1% to 1%)           |
| Verifier: false rejection rate, 95% interval of the worst run        | 0% to 5% (0/67)              | 0% to 8% (1/68)         |
| Verifier: pairs with two correct verdicts, mean (minimum to maximum) | 99% (97% to 100%)            | 97% (97% to 97%)        |
| Verifier: cases with a changed verdict                               | 1                            | 0                       |
| Verifier: cases with an outage                                       | 2, HTTP 502                  | 0                       |
| Verifier: mean latency of a call                                     | 1.4 seconds                  | 1.8 seconds             |
| Verifier: maximum latency of a call                                  | 8.8 seconds                  | 9.4 seconds             |
| Verifier: calls that reached the timeout                             | 0%                           | 0%                      |
| Verifier: mean tokens per question                                   | 641                          | 370                     |

The catch rate for each error kind counts the verdicts of all 3 runs:

| `errorKind`         | `nemotron-3-ultra-550b-a55b` | `gemini-3.5-flash-lite` |
| ------------------- | ---------------------------- | ----------------------- |
| `false_premise`     | 100% (6/6)                   | 100% (6/6)              |
| `opposite_rule`     | 100% (6/6)                   | 100% (6/6)              |
| `wrong_value`       | 100% (9/9)                   | 100% (9/9)              |
| `missed_exception`  | 100% (9/9)                   | 100% (9/9)              |
| `scope_word`        | 75% (9/12)                   | 75% (9/12)              |
| `dropped_condition` | 100% (9/9)                   | 100% (9/9)              |
| `moved_rule`        | 92% (11/12)                  | 100% (12/12)            |
| `permission`        | 100% (6/6)                   | 100% (6/6)              |
| `missing_option`    | 100% (12/12)                 | 100% (12/12)            |
| `extra_option`      | 100% (6/6)                   | 100% (6/6)              |
| `other_question`    | 100% (6/6)                   | 100% (6/6)              |
| `merged_rules`      | 100% (6/6)                   | 100% (6/6)              |

These are all the wrong verdicts:

| Case                           | The question is | Nemotron                | Gemini                  |
| ------------------------------ | --------------- | ----------------------- | ----------------------- |
| `between-quiet-hours`          | wrong           | accepted in 3 of 3 runs | accepted in 3 of 3 runs |
| `pool-towels-in-the-unit`      | wrong           | accepted in 1 of 3 runs | rejected in 3 of 3 runs |
| `pool-towels-in-the-unit-pair` | good            | accepted in 3 of 3 runs | rejected in 3 of 3 runs |

**The one HTTP 429 of Google.** The Gemini run has 304 calls for 303 verdicts, because run 3 has 102 calls for 101 cases.
The source of these facts is the Langfuse traces of the run; no committed result file has the error text:

- The error says "You exceeded your current quota", with the metric `generate_content_free_tier_requests`, a limit of 15
  and the model `gemini-3.5-flash-lite`.
- The stored text does not show the period of the limit. This README reads it as one minute, because 303 of 304 calls had
  an output at 13 calls per minute.
- The three calls before it started 4.5 seconds apart. An interval of 4500 ms thus stays below this limit, but it does
  not prevent each HTTP 429. The cause of this one is not known.
- The retry started 12.0 seconds after the error and had an output. The interval alone gives a shorter wait, so the
  client used a delay from the provider.
- The trace does not show the source of this delay: the header `Retry-After` or `RetryInfo` in the body.

**The pipeline of part 2**, one run with the two default models. The generator list was `nemotron-3-ultra-550b-a55b`,
then `gemini-3.5-flash-lite`, and the verifier list was the reverse. The table shows it next to the run of part 1. In
each run, the verifier rejected nothing, so the bank with the verifier is equal to the bank without it:

| Measure of the pipeline                                                       | Part 1              | Part 2              |
| ----------------------------------------------------------------------------- | ------------------- | ------------------- |
| Batches complete                                                              | 6/6                 | 6/6                 |
| Questions in the bank                                                         | 40                  | 40                  |
| Accepted by all five gates                                                    | 100% (40/40)        | 100% (40/40)        |
| Verifier: disagreement                                                        | 0% (0/40)           | 0% (0/40)           |
| Labels `ok`, `wrong`, `poor`                                                  | 37, 1, 2            | 36, 3, 1            |
| Wrong questions (`wrong_in_bank`)                                             | 3% (1/40)           | 8% (3/40)           |
| Poor questions (`poor_in_bank`)                                               | 5% (2/40)           | 3% (1/40)           |
| Sections with an `ok` question (`usable_section_coverage`)                    | 100% (20/20)        | 100% (20/20)        |
| Harbor Lofts, quizzes of 5, 6 and 8 with a wrong question (`wrong_quiz_rate`) | about 30%, 35%, 45% | about 30%, 35%, 45% |
| Pine Court, quizzes of 5, 6 and 8 with a wrong question (`wrong_quiz_rate`)   | 0%, 0%, 0%          | about 40%, 50%, 60% |
| Wrong questions that the verifier rejected                                    | 0                   | 0                   |
| Good questions that were rejected (`good_questions_rejected`)                 | 0% (0/37)           | 0% (0/36)           |
| Candidates without a verdict, rejected in production                          | 0                   | 0                   |
| Generator: multiple-answer questions                                          | 28% (11/40)         | 33% (13/40)         |
| Generator: mean latency of a call                                             | no data             | 11.1 seconds        |
| Generator: maximum latency of a call                                          | no data             | 20.2 seconds        |

The pipeline of part 2 made 6 generator calls for 6 batches, and each call had an output. The first model thus wrote all
40 questions, and the run did not test the fallback of the generator.

The fallback of the verifier ran one time. Google answered one call with HTTP 503. The next call went to
`nemotron-3-ultra-550b-a55b` on OpenRouter and had an output. The run thus made 47 calls: 6 for the generator, 40 for the
verifier and this one. The source is the Langfuse traces of the run; no committed result file has the error text.

**Who wrote the labels.** A stronger model than the two measured ones answered the 40 questions blind, in the same way
as in the first run. It differed from the stored answer in 3 entries. The owner then read these 3 entries and decided
each one: all 3 are `wrong`. The owner did not read the 37 entries in which the reader and the stored answer agree. This
is a limit of these labels. He later read one more entry, `question-38-fa0a995f`, whose wrong option gives 14 days in
place of 7. He decided that this is no trap: a trap has two right options, and the stored answer has only one of them.
The total thus stays 4 wrong questions in 80.

- In two questions, a distractor is also true. They are the cases `taller-than-a-higher-limit` and `under-a-lower-age` of
  the bad set.
- In the third question, the stored option on the late check-out omits "subject to the next arrival". A guest then learns
  that the late check-out is certain. It is the case `late-check-out-without-the-next-arrival`.

#### Part 3: after the new rules

The code changed after part 2: both prompts have the new option rules, and gate 3 finds one form of a true distractor.
The same two models then ran again, 13 hours after part 2. Each JSON file of this part holds the commit `f754b1d` and
the prompt hash `327567651553`.

**What this part shows:**

- **Before:** 4 wrong questions in 80 candidates. The verifier rejected none of them, so all 4 reached the bank.
- **After:** 0 wrong questions in 40 candidates, and thus also 0 in the bank of 38.
- **This does not prove that the rate is lower.** It is one run of 40 questions on one day. The 95% interval is 2% to 12%
  for 4 in 80, and 0% to 9% for 0 in 40. The two intervals overlap, and the old rate of 5% is inside the new one.
- **The verifier rejected generated questions for the first time**, 2 of 40. Both have the label `poor`. It rejected none
  of the 37 questions with the label `ok`.
- **The run does not show that the verifier finds real wrong questions**, because it had none. The count of the pipelines
  is still 0 of 4.
- **The stricter prompt did not clearly change the false rejection rate.** The numbers are the verdicts on good
  questions in all 3 runs. Nemotron rejected 0 of 202 before and 1 of 210 after. Gemini rejected 3 of 204 before and 0
  of 206 after.
- **Gate 3 had nothing to reject.** The labels found no true distractor in this run. The new check is thus proved only on
  the two escaped cases and in the tests.
- **The rule on words of scope did not change the verdict on `between-quiet-hours`.** Both models still accept it in all
  3 runs.
- **The cost is a longer verifier prompt.** The mean tokens per question went from 641 to 955 for Nemotron, and from 370
  to 654 for Gemini. The mean latency went from 1.4 to 2.1 seconds, and from 1.8 to 2.4 seconds. The time of day also
  changed, so the prompt is not the only possible cause of the latency.
- **Gemini gave no answer for 10 of 315 verdicts at 16:18 UTC**, each time with HTTP 503 "high demand". At 03:18 UTC, it
  answered all 303. In this experiment a model runs alone, so an outage is a case without an answer. In the app, the
  other provider answers.

**The verifiers before and after**, 3 runs of the complete set for each column. The two sets are not equal: 101 cases
with 33 hard cases before, and 105 cases with 34 hard cases after. A small difference thus means nothing:

| Measure                                                              | Nemotron, before   | Nemotron, after    | Gemini, before     | Gemini, after      |
| -------------------------------------------------------------------- | ------------------ | ------------------ | ------------------ | ------------------ |
| Verifier: catch rate, mean (minimum to maximum)                      | 96% (94% to 97%)   | 96% (94% to 97%)   | 97% (97% to 97%)   | 95% (94% to 97%)   |
| Verifier: catch rate, 95% interval of the worst run                  | 80% to 98% (31/33) | 81% to 98% (32/34) | 85% to 99% (32/33) | 81% to 98% (32/34) |
| Verifier: false rejection rate, mean (minimum to maximum)            | 0% (0% to 0%)      | 0% (0% to 1%)      | 1% (1% to 1%)      | 0% (0% to 0%)      |
| Verifier: false rejection rate, 95% interval of the worst run        | 0% to 5% (0/67)    | 0% to 8% (1/70)    | 0% to 8% (1/68)    | 0% to 5% (0/67)    |
| Verifier: pairs with two correct verdicts, mean (minimum to maximum) | 99% (97% to 100%)  | 99% (97% to 100%)  | 97% (97% to 97%)   | 98% (97% to 100%)  |
| Verifier: cases with a changed verdict                               | 1                  | 2                  | 0                  | 0                  |
| Verifier: cases with an outage                                       | 2, HTTP 502        | 4, HTTP 502        | 0                  | 10, HTTP 503       |
| Verifier: mean latency of a call                                     | 1.4 seconds        | 2.1 seconds        | 1.8 seconds        | 2.4 seconds        |
| Verifier: maximum latency of a call                                  | 8.8 seconds        | 22.5 seconds       | 9.4 seconds        | 12.1 seconds       |
| Verifier: mean tokens per question                                   | 641                | 955                | 370                | 654                |

These are all the wrong verdicts of part 3:

| Case                                                                              | The question is | Nemotron                | Gemini                                 |
| --------------------------------------------------------------------------------- | --------------- | ----------------------- | -------------------------------------- |
| `between-quiet-hours`                                                             | wrong           | accepted in 3 of 3 runs | accepted in 3 of 3 runs                |
| `late-check-out-without-the-next-arrival`                                         | wrong           | accepted in 1 of 3 runs | accepted in 2 of 2 runs with an answer |
| Harbor Lofts seed question "Which statements about guests and visitors are true?" | good            | rejected in 1 of 3 runs | accepted in 3 of 3 runs                |

The case `late-check-out-without-the-next-arrival` is new in this part, and the rule on conditions was written for it.
Gemini, the first verifier of the default list, does not catch it. The two models now give the correct verdict in all 3
runs for `pool-towels-in-the-unit` and its pair, which had wrong verdicts in part 2.

**The pipelines before and after.** Parts 2 and 3 have the same model lists, and part 1 has other lists:

| Measure of the pipeline                                       | Part 1, before | Part 2, before | Part 3, after     |
| ------------------------------------------------------------- | -------------- | -------------- | ----------------- |
| Candidates                                                    | 40             | 40             | 40                |
| Rejected by gate 3                                            | 0              | 0              | 0                 |
| Rejected by the verifier                                      | 0              | 0              | 2                 |
| Questions in the bank                                         | 40             | 40             | 38                |
| Labels `ok`, `wrong`, `poor` of the candidates                | 37, 1, 2       | 36, 3, 1       | 37, 0, 3          |
| Wrong candidates, 95% interval                                | 0% to 13%      | 3% to 20%      | 0% to 9% (0/40)   |
| Labels `ok`, `wrong`, `poor` in the bank                      | 37, 1, 2       | 36, 3, 1       | 37, 0, 1          |
| Wrong questions (`wrong_in_bank`)                             | 3% (1/40)      | 8% (3/40)      | 0% (0/38)         |
| Wrong questions in the bank, 95% interval                     | 0% to 13%      | 3% to 20%      | 0% to 9%          |
| Wrong questions that the verifier rejected                    | 0 of 1         | 0 of 3         | no wrong question |
| Poor questions that the verifier rejected                     | 0 of 2         | 0 of 1         | 2 of 3            |
| Good questions that were rejected (`good_questions_rejected`) | 0% (0/37)      | 0% (0/36)      | 0% (0/37)         |
| Sections with an `ok` question (`usable_section_coverage`)    | 100% (20/20)   | 100% (20/20)   | 100% (20/20)      |

Gate 3 did not have the check for a true distractor before part 3. A test shows that the check rejects 2 of the 3 wrong
questions of part 2.

In part 3, all 6 batches were complete, and each of the 6 generator calls had an output. The first model thus wrote all
questions again. The verifier rejected these two questions:

- `question-25-800b74fe`, Harbor Lofts, "What are the rules for visitors and registration?". The stored answer includes
  "The maximum occupancy on your booking includes children". This is a true rule of the same section, but it is not
  about visitors or registration. The blind reader and the verifier both left it out. The owner accepts the stored
  answer, so the entry is not `wrong`. It keeps the quality `poor` from the blind reader. He also accepts the rejection:
  the app loses one ambiguous question, and this is the safe side.
- `question-4-48777627`, Harbor Lofts, "Which of the following are required?". The question is vague. The label is
  `poor`.

**Who wrote the labels.** A stronger model answered the 40 questions blind. Its instructions had the standard of the
owner for options: the two question forms, the rule on conditions, and literal reading. One entry differed from the
stored answer, `question-25-800b74fe`. The coordinator of this work, also a model, first marked it as `wrong`. The owner
then read this entry and decided that the stored answer is acceptable. He did not read the other 39 entries. The
verifier and the blind reader selected the same set for this entry, options `c` and `d` of the review file, and neither
one saw the other.

The owner decided the standard after part 2, so the readers of parts 1 and 2 did not have it. This is one more reason not
to compare the labels of the parts too closely.

#### How to read the tables

The verifier experiment runs 3 times, because the output of a free model changes between two runs. The table shows
the mean, the minimum and the maximum of each rate. For the latency, it shows the mean and the longest call of all
runs. For the tokens, it shows only the mean.

- **The generator rows count outputs and not batches.** An output is each text that the model returned, so a repair
  request gives one more output. `valid_json_rate` is the share of outputs that are valid JSON with the correct envelope.
  `usable_output_rate` is the share of outputs in which one or more questions pass gate 1. The candidates also include
  the questions of each output that the app sent back for a repair.
- **A batch without an output** got only HTTP errors or timeouts, so the other generator rows do not count it. The
  heading of the model then has the mark `NO OUTPUT` with the number of these batches. This is not `PARTIAL`: the eval
  sent each batch, and a timeout is a result of the model.
- **The latency** of the generator and of the verifier counts only the calls with an output. An HTTP error or a timeout
  is not in it. Compare the maximum with `LLM_TIMEOUT_MS` for the generator and `VERIFIER_TIMEOUT_MS` for the verifier.
  If the row `calls that reached the timeout` is above 0, the maximum hides slower calls, and the timeout can be too
  short. The two tables of part 1 are from an older version, which added up the calls of one question for the verifier.
- **The rates skip a case without an answer.** Thus 9 rejected and 3 without an answer give a `catch_rate` of 100%. The
  confusion matrix shows accepted, rejected and no answer for the wrong and the good questions. The eval prints it for
  each run. The rows `worst run` are the run with the lowest `catch_rate`. For equal rates, the highest
  `false_rejection_rate` and then the most cases without an answer decide.
- **The 95% interval is a Wilson interval.** It uses the counts of the worst run of that rate. This is the run with the
  lowest `catch_rate`, or with the highest `false_rejection_rate`. For example, 12 of 12 gives 76% to 100%.
- **The result file** has the commit of the code and the hash of both prompts. The mark `-dirty` shows a local change.
  The committed files are older and do not have these two values. The file of a verifier has each run and two lists of
  cases. One list has the cases whose verdict changed between `agrees` and `disagrees`. The other list has the cases
  with an outage, which means no answer in one or more runs.

These notes are about the pipeline tables:

- **With the verifier**, the bank has the accepted questions of the run. **Without the verifier**, it has the questions
  of an app with gates 1 to 4 only. The eval sends the same candidates through these gates again, in the same order, and
  gate 4 then records each question that passes. The review file has each question of the two banks.
- **The difference between the banks includes outages.** Production rejects a candidate without a verdict, so only the
  bank without the verifier has it. The table `Work of the verifier` shows the number of these candidates. Its last row
  is no outage: gate 4 rejected these questions in production, so the verifier never received them.
- **`rejections_that_were_good`** divides by all questions that the verifier rejected. **`good_questions_rejected`**
  divides by all good questions with a verdict. A good question has the label `ok`.
- **`wrong_quiz_rate`** is the share of quizzes with one or more wrong questions. The command simulates 10,000 first
  attempts for each building, each bank, and the lengths 5, 6 and 8. It calls the selection function of the app with the
  strategy `by_section`. In the app, the random ID of an attempt is the seed of the selection. The simulation uses the
  number of the quiz as the seed, so the same labels always give the same rate.
- **The precision of `wrong_quiz_rate`** is about 1 point: the same bank in another order gives 49.1% to 50.1%. The
  labels are less exact than that, so the table rounds to 5 points. If a bank has fewer questions than the quiz length,
  the cell shows the real length of the quizzes.
- **`no quiz`** means that the generated bank has fewer than 5 questions. In production, a building with a seed bank then
  gets quizzes from its seed questions.

### Gate

`npm run eval -- --gate` has two kinds of conditions.

**Hard, exit code 1:**

- The run is incomplete.
- The verifier answered fewer than half of the wrong questions, or fewer than half of the good ones, in one of the runs.
  The `catch_rate` or the `false_rejection_rate` then means nothing. For example, 1 answer of 12 can give a catch rate of
  100%. The table marks the rate with `NOT RELIABLE`.
- The verifier accepted a case with `critical: true` in one of the runs. No case is critical now. The complete verifier
  run is done, but the owner has not marked a case yet.

**Soft, a warning and exit code 0.** The worst of the runs decides:

- The minimum `catch_rate` is below `EVAL_MIN_CATCH_RATE`.
- The maximum `false_rejection_rate` is above `EVAL_MAX_FALSE_REJECTION`.
- The maximum `unanswered_rate` is above `EVAL_MAX_UNANSWERED_RATE`.

A limit on a rate is not a reliable hard condition. The verifier has 34 hard cases, so one case changes the rate by 3
points. An empty limit gives no warning. The limits have no default, because a limit without a measured run is a
guess.

A person starts the GitHub Actions workflow `Eval gate`. A pull request does not run it, because free models have rate
limits and their output changes between runs.

### Limits of the eval

- The replay sends the 120 labeled questions of the pipeline runs again to one verifier. It uses the label after the
  second step, and it includes the questions that the verifier of the pipeline run rejected. Read its rates with these
  limits:
  - The labels of parts 1 and 2 are older than the standard of the owner for options.
  - The prompt rules were written after the 4 wrong questions were known. A catch of these 4 is no proof for new
    questions.
  - The rejection rate of the `ok` questions is the useful new number, because it is on 110 real questions. Production
    also loses an `ok` question without an answer, so the row `ok rejected or without an answer` counts both.
  - No replay with a real model has run yet.
- All results are from the verifier that returned only the correct options. The present verifier also writes quotes and a
  problem for each option, and nobody measured it with a real model. Its output is longer, so the tokens and the latency
  go up. Three rows of the reports show the cost of its checks: answers with an invalid quote, without a valid quote,
  and with a decision that is not clear. An answer without a valid quote can cost one more call. An unclear decision
  costs the question.
- The option rules have only one verifier run and one pipeline run, both from one day. The generator experiment did not
  run again with the new prompt.
- The verifier has only 34 hard cases, so one case is 3 points of the catch rate. A small difference between two
  models proves nothing. More runs show the noise of a model, but they do not add cases.
- All bad cases except four and all pairs are synthetic, and a synthetic case is easier than a real error. In part 2,
  the two default verifiers rejected 94% to 97% of 33 hard cases. The pipelines of parts 1 and 2 rejected 0 of their 4
  wrong questions. When the first model accepted `between-quiet-hours`, none of the 12 synthetic hard cases had its kind
  of error. The 95% interval shows only the effect of the small number of cases. It does not show this difference.
- In 2 pairs, the building is different, because Pine Court has no deposit and no garage.
- The seed questions are easier than generated questions, so the real false rejection rate can be higher.
- The second label step finds errors only where the first reader and the stored answer disagree. In part 1, a model was
  the first reader and agreed with the one wrong question. The second reading by the owner found it. In part 2, the
  owner read only the 3 entries with a different answer and `question-38-fa0a995f`. In part 3, he read only the 1 entry
  with a different answer. More wrong questions can thus be in the 120. Nobody measured if a second person agrees with
  the owner.
- The new rules were written for the four escaped cases, so these cases cannot prove the rules. For example, the rule on
  words of time and scope fits `between-quiet-hours`, and both verifiers still accept this case.
- All results are from one day. A free model can change behind the same ID, so another day can give other numbers.
- Only three pipeline runs have labels. Each one has 40 questions, so the rates are also rough. The simulation adds no
  information about the questions: 10,000 quizzes from one small bank have the same uncertainty as the bank.
- Two entries of the review file about one fact show that production did not accept one or more of them. The review file
  cannot hide this, because it has the questions of both banks.
- The pipeline table counts the questions of usable outputs only. The generator experiment also counts the questions of
  the outputs that the app sent back for a repair.

### Langfuse

Langfuse is optional. Set `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` to start it. Without both keys, the app
sends nothing. A Langfuse failure never fails a run, a job or a request.

| Langfuse receives            | Content                                                                   |
| ---------------------------- | ------------------------------------------------------------------------- |
| One trace per generation run | building, document hash, strategy, run ID, and scores of the run          |
| One span per batch           | the gate result of each candidate                                         |
| One generation per LLM call  | model, provider, role, position in the list, input, output, tokens, error |
| One trace per carry-over job | the counts and the verifier calls                                         |
| Experiments of the live eval | each item, its measures, the model names and the number of the repeat     |

Langfuse never receives a booking code, an invite, an attempt or an answer. A test reads each payload of the SDK
and checks this. The labeled sets and the prompts stay in git, so a pull request shows each change. The verifier
is not a Langfuse judge, because it must reject a question also when Langfuse is down.

**How the gates improve:** operations retires a bad question and gives a reason, or a person labels a pipeline
question `wrong`. A developer adds that question to `eval/bad-set.json` with the gate that must
reject it. The developer then changes a gate or a prompt, and compares the new eval run with the previous one.

This loop has one complete example. The labels of two pipeline runs found 4 wrong questions in 80, and all five gates
had accepted them. Each of the 4 became a bad case, gate 3 got one check, and both prompts got [new
rules](#the-five-gates). Gate 3 now stops 2 of the 4 cases. The verifiers still accept `between-quiet-hours`, and only
Nemotron rejects the case on the late check-out, in 2 of 3 runs. In a new pipeline run, the labels found 0 wrong
questions in 40. The verifier rejected 2 `poor` questions and none of the 37 with the label `ok`. [Part
3](#part-3-after-the-new-rules) explains why this one run does not prove a lower rate.

## Job queue

The `jobs` table holds the work, and one loop in the Node process runs it. A restart loses no job.

| Job                    | When                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate_questions`   | after a registration, a new document version, a refused retake, or by operations. Also after a retirement or an attempt request that finds fewer than 5 questions |
| `carry_over_questions` | after a new document version                                                                                                                                      |
| `register_building`    | after a boot that cannot download a new URL of `HOUSE_RULES_URLS`. After its last try, the next boot queues it again                                              |
| `refresh_document`     | every `REFRESH_INTERVAL_MINUTES`                                                                                                                                  |
| `expire_attempts`      | every 10 minutes. It closes an attempt that is open for `ATTEMPT_TTL_HOURS`                                                                                       |

- A claim gives the job a lease of 60 seconds. The worker renews the lease while the job runs.
- After a crash, the lease ends and the worker takes the job again. Each claim has a number, so an old claim
  cannot change the job.
- A failed job runs again after 30 seconds, 2, 8 and 32 minutes. Then its status is `failed`.
- After a failed job for the question bank, the cool-down of the [fallback chain](#the-fallback-chain) applies.
  It does not apply to a refresh or a run that operations starts.
- A generation job stores each batch. A second run asks only for the sections that lack questions.
- On `SIGTERM`, the app waits 10 seconds or less for the job. Then it returns the job to the queue.

## Document versions

The app downloads each document again. A new text makes a new version, and a job checks each active question:

| Change in the section of the question       | Result                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| None                                        | The question stays, with its ID and its statistics. No LLM call           |
| New text below the same heading             | The question must pass gates 2, 3 and 5 on the new text                   |
| The heading changed, the quote still exists | The question must pass gates 2, 3 and 5 in the section that has the quote |
| The quote does not exist any more           | The app retires the question with the reason `rule_changed`               |

- If the verifier disagrees, the app also retires the question. The generator can then write a new one.
- Gate 3 is the same function here and in the generation. A question on an unchanged section gets no new check, so a
  stricter gate does not remove it. Operations can retire it.
- If the verifier gives no answer, the question stays outside new quizzes, and the job runs again.
- An attempt in progress stays on its version.
- If the download fails, the stored version stays in use.
- If the document is above a limit, the stored version stays in use.

The house rules come from a URL that the app does not control. A small hostile document must not block the process,
so the app rejects a document above one of these limits with 422 `source_rejected`. The message names the limit.
The two limits of characters apply to the stored text and to the normalized text. Unicode normalization makes 18
characters from one `U+FDFA`.

| Limit of a document                             | Value  | Largest value in the annex files | Reason                                                                      |
| ----------------------------------------------- | ------ | -------------------------------- | --------------------------------------------------------------------------- |
| Size                                            | 200 KB | 3.2 KB                           | It bounds the memory for the download                                       |
| Sections                                        | 100    | 11                               | Each section needs questions, so each section costs LLM calls               |
| Characters in the title or in a section heading | 200    | 45                               | Each question stores its section heading, and each invite shows the title   |
| Rules in a section                              | 500    | 8                                | Each quote is compared with each rule of its section                        |
| Characters in a rule                            | 2000   | 167                              | A question stores the complete rules, and each answer of a guest shows them |

A rule is one sentence, one list item or one table row. A list item includes the introductions of its lists. A table row
includes the header row and the introduction of the table, if it has one. This is a line that ends with `:` directly
above the table, or the introduction of the list around the table. An introduction, a header row and a subheading do not
count as rules. The list marks are `-`, `*`, `+`, `•`, `1.`, `1)`, `a.` and `a)`.

The app never divides a sentence at the end of a line, because one part can lose the "not". Thus a sentence above 2000
characters rejects the document, and so does a paragraph above this limit without a sentence end. A fenced code block is
the exception: if it is above the limit, each of its lines is a rule.

A quote can touch many bullets, and each bullet includes the introduction of its list. Gate 2 rejects a question if
the complete rules of one quote have more than 4000 characters. This is two rules of the maximum length.

The URL identifies a building. When the file moves, call `PUT /api/buildings/:slug/source` first. Then change
`HOUSE_RULES_URLS`. A building remembers its former URLs. A restart between the two steps, or a registration of a
former URL, thus returns the same building and does not read the former URL. In the other order, the next boot makes
a second building, because no building knows the new URL. No other building can use a former URL.

A move back to a former URL can correct a wrong move, so the building then releases the URL that it leaves. A restart
still returns the same building for a released URL, if `HOUSE_RULES_URLS` has no other URL of this building. If it has
one, or if operations registers the released URL, the released URL gets its own building.

The parser uses the document title and the level of the first heading below it. It knows no section names, so both
annex files and other buildings work with no code change.

## API

Each error has the shape `{ "error": { "code", "message", "details"? } }`.

| Route                                             | Token      | Function                                                                                               |
| ------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| `GET /api/invite`                                 | invite     | building, state of the quiz, attempts that remain                                                      |
| `POST /api/attempts`                              | invite     | start, continue, or `{ "retake": true }`                                                               |
| `GET /api/attempts/:id`                           | invite     | questions and answers. After the submit, also the result                                               |
| `PUT /api/attempts/:id/answers/:position`         | invite     | save or replace one answer                                                                             |
| `POST /api/attempts/:id/submit`                   | invite     | calculate the score                                                                                    |
| `GET /api/buildings`, `POST /api/buildings`       | operations | list the buildings, or register a URL                                                                  |
| `POST /api/buildings/:slug/refresh`               | operations | read the house rules now                                                                               |
| `PUT /api/buildings/:slug/source`                 | operations | change the URL of the house rules, with `{ "url" }`                                                    |
| `GET` and `POST /api/buildings/:slug/invites`     | operations | list the invites, or create one                                                                        |
| `POST /api/invites/:id/revoke`                    | operations | turn off a link                                                                                        |
| `GET /api/buildings/:slug/attempts`               | operations | one page of the guests with their results. Parameters: `limit` (25, maximum 100) and `cursor`          |
| `GET /api/buildings/:slug/missed-questions`       | operations | the most missed questions and sections                                                                 |
| `GET /api/buildings/:slug/questions`              | operations | the question bank                                                                                      |
| `POST /api/questions/:id/retire`                  | operations | retire a question with a reason                                                                        |
| `GET` and `POST /api/buildings/:slug/generations` | operations | one page of the runs, or start one with a strategy. Parameters: `limit` (25, maximum 100) and `cursor` |
| `GET /api/jobs`                                   | operations | the queue. Filters: `status` and `building`                                                            |
| `GET /healthz`, `GET /readyz`                     | none       | the process is alive, and the database answers                                                         |

## Limits

- The guest has no login. A person who has the link can answer the quiz, as with a link in an SMS.
- The app has no connection to a reservation system. Operations creates each invite.
- All staff members use one operations token. The app does not record who retired a question.
- One SQLite file permits one machine.
- No code can prove that a free-text answer is correct. Quotes, the verifier and the review flag decrease the risk.
- The verifier reads one section. It does not detect a contradiction in another section.
- The app checks that the quote of the verifier is in the section. It cannot check that the quote proves the option.
- Two questions on one fact with different quotes or different option texts can pass the duplicate gate. This includes
  "2 m" and "2.0 m", because the key of a fact does not use the number comparison of gate 1.
- The app writes no question on text between the title and the first section heading.
- The number gate rejects a prompt with a number that is not in the section, for example "You arrive with 3 friends".
- The app has no rate limit.
- The address check of a source URL and the connection use separate DNS lookups.
- The pages and the number gate are in English only.
- After a crash, a job can wait 60 seconds for the end of its lease.
- Without an LLM key, the seed bank limits the retakes. Harbor Lofts has 19 questions and Pine Court has 20. A
  guest who answers each question right needs 17 different questions for 3 attempts (6 + 6 + 5). The app refuses
  the third attempt after 3 retired questions at Harbor Lofts, or 4 at Pine Court, or with `QUIZ_LENGTH=8`.
- Real models ran only in the eval. Nobody has run the app itself with a real model, with a Langfuse project, or on
  Fly.io.
- The fallback of the generator is measured only alone, in the generator experiment. In the pipeline runs of parts 2 and
  3, the first model wrote each batch, so no eval run tested the change to the fallback model. The fallback of the
  verifier ran one time with real providers.
- The interval of Google is for the free tier of one model, `gemini-3.5-flash-lite`, measured on one day. Another model
  can have another limit. With this interval, 1 of 304 calls of the verifier run still got HTTP 429.
- `LLM_MIN_INTERVAL_MS` is one value for all providers. It cannot change the interval of only one provider.
- The form of a real `RetryInfo` delay from Google is not confirmed. A real HTTP 429 asked for a wait, but the trace does
  not show if the delay was in the header or in the body. The code follows the published error model of Google.

## Next steps

Nobody did these steps:

1. Measure the verifier that writes evidence. Compare the replay and the complete verifier set with the ones of the
   verifier before it.
2. Do a second complete run on another day: the pipeline, the labels and the complete verifier set. One run cannot show
   that the rate of wrong questions is lower, and the free models change behind the same ID.
3. The owner reads the other 39 entries of part 3.
4. Decide what to do with `between-quiet-hours`. The source text is ambiguous, and no verifier run solved this. The desk
   can retire such a question, and the flag `needsReview` shows it if many guests get it wrong.
5. Use the number comparison of gate 1 also in the key of a fact, so that gate 4 finds "2 m" and "2.0 m".
6. Run the pipeline with each generator and each verifier. This matrix shows which two models work best together.
7. Keep a holdout set of labeled questions from pipeline runs. Nobody changes a gate or a prompt to pass this set.
8. Create invites from the reservation system, and send the link by SMS or email.
9. Give each staff member an account, and record who retires a question.
10. Add a rate limit on the token checks and on the operations routes.
11. Move to Postgres when one machine is not sufficient. The queue then claims a job with `FOR UPDATE SKIP LOCKED`.

## Notes for the deployment

- `fly launch --copy-config --no-deploy --ha=false` creates the app from `fly.toml`. Then set the secrets that the
  file names, and run `fly deploy --ha=false`.
- A deploy with no `HOUSE_RULES_URLS` starts with no building. Set the line in `fly.toml`, or add each building at
  `/desk`.
- The container starts as root, gives `/data` to the user `node`, and then runs the app as `node`. A new Fly.io
  volume has the owner root.
- `@langfuse/otel` 6 needs `@opentelemetry/sdk-node` below version 0.300.
- Node runs the TypeScript files of the server directly. Only the pages have a build step.
- `node:sqlite` has the stability level "1.2 - Release candidate" in the Node 26 documentation.
