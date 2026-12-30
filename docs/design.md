# Design details

The [README](../README.md) has the overview. This file has the details of each part.

## Folders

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

## The request path of a guest

1. The browser reads the invite token from the URL fragment. A fragment never goes to a server, so no log and no proxy
   receives it. The page sends the token in the `Authorization` header.
2. `GET /api/invite` compares the SHA-256 of the token with the stored hash. It returns the state.
3. `POST /api/attempts` selects the questions from the bank. One transaction stores the questions, their order and their
   weights.
4. `PUT /api/attempts/:id/answers/:position` saves each answer. A reload continues at the same place.
5. `POST /api/attempts/:id/submit` calculates the score in one transaction. A second submit returns the same result.

Before the submit, no response contains a correct option, a quote or a risk value. A test scans the responses.

## The five gates

The app stores each rejected question with its gate and the reason.

- **Gate 1, schema.** Two options are equal if they have the same number in another notation, such as "2 m" and "2.0 m".
- **Gate 2, grounding.** The app replaces each quote with its complete sentences, because a short quote can omit a "not"
  or the introduction of its list. It ignores a period, an ellipsis and quotation marks at the two ends of a quote.
  These marks do not count for the minimum length of a quote, except one period at the end. The complete rules of one
  quote have 4000 characters or fewer.
- **Gate 3, numbers.** It also rejects a prompt with a number that is not in the section. It finds one form of trap: two
  options are equal except for the limit of a group with a duty or a prohibition. If "Guests under 18 must …" is
  correct, "Guests under 16 must …" is not a wrong option.
  - It does not read a value, a permission, or a sentence with "only" or a second clause. There, another number is
    false.
  - It can reject a good question, for example if the smaller group has an exception. The cost is one candidate.
- **Gate 4, duplicate.** It compares the prompt, and the fact: the quotes with the correct options.
- **Gate 5, verifier.** The next section describes it.
- **The seed questions** pass gates 1 to 4 each time the app loads them. A person reviewed them against the annex text,
  so the app does not send them to gate 5.

### The verifier

The verifier receives the section, the question and the options, but not the stored answer. For each option it writes
its quotes, then the problem, and then the decision. A model writes in order, so it has the evidence before it decides.

The app checks the output in this order:

1. The output is one JSON object with the right shape, without a duplicate key and without other text. If not, the model
   gets one repair request, and then the next model answers.
2. One decision differs from the stored answer: the verdict is `disagrees`, and the app rejects the question. It asks no
   second time and no other model, so a repair request cannot turn this decision into an agreement. This rule holds only
   for an output with the right shape. The app reads no decision in another output, so step 1 can hide a disagreement.
3. All decisions agree, but the verifier names a problem with a correct option: the verdict is `unclear`, and the app
   rejects the question. Some short texts, such as "None." or "No issues", name no problem. The app does not try to
   understand another text, so "The option matches the quote." is also not clear.
4. A correct option has no quote that is in the section: the model gets the repair request, and then the next model
   answers. A complete sentence, list item or table row can be short, for example "No pets.". A short text that is in
   two lists is no valid quote. A subheading, an introduction or a table header alone is also none, as is the section
   name.
5. If no model gives a valid output, the app rejects the question.

The reason names each option that decided against the question, with the problem or the complete rules around the
quotes. A repair request has no document text outside the tags.

### The rules for options

The quiz teaches the rules, and it must not trick the guest. The owner decided this after three questions of a pipeline
run were wrong for this reason. Both prompts have these rules:

- If the question asks for a value, such as "When is the gym open?", only the exact value of the section is correct.
  Each other value is a fair wrong option, also a shorter time range or a longer period.
- If the question asks for rules or for true statements, the guest judges each option alone. A statement that follows
  from a rule is true, so it is a trap as a wrong option.
- A correct option that states a rule keeps each condition, such as "subject to the next arrival". An option that gives
  only one value, such as the days or a price, can leave the condition out.

## The fallback chain

Each step runs only if the previous step fails.

1. **The first model of the list.** If its output has the wrong shape, it gets one repair request with the errors. After
   HTTP 429, the client waits for `Retry-After` and tries one more time. Without this header, it reads the delay in the
   error body of Google (`RetryInfo`). It waits 30 seconds or less. A timeout or another HTTP error goes to the next
   model.
2. **The next models**, with the same rules. `VERIFIER_MODELS` is `LLM_MODELS` in reverse order by default, so the first
   generator and the first verifier are from two vendors.
3. **The stop.** If no model writes text and at least one answers HTTP 429, the run stops and sends no more calls.
4. **The seed bank**, if the active bank has fewer than 5 questions. It loads after the first batch with an LLM failure,
   and at the end of the run. It loads only for the exact text of the two annex files.
5. **The job queue** tries the job 5 times in 43 minutes. Then the app waits before the next job:
   `GENERATION_COOLDOWN_HOURS` (6) with 5 questions or more, or `EMPTY_BANK_COOLDOWN_MINUTES` (60) with fewer. The next
   attempt request or recurring refresh then queues the job.
   - A refresh or a run that operations starts does not wait. A new document version has its own job, so it does not
     wait.
   - A retirement that leaves fewer than 5 questions does not wait, because the job can load the seed questions.
6. **The guest.** With fewer than 5 questions, `POST /api/attempts` returns `503` with `Retry-After`, and the page says
   that the quiz is not ready.

### The providers

Each entry of `LLM_MODELS` and `VERIFIER_MODELS` is `<provider>:<model>`. `src/llm/providers.ts` has one row for each
provider. The client keeps the interval between two calls to one provider, and the providers do not wait for each other:

| Provider     | Key                  | Interval | Calls per minute | Limit per minute                |
| ------------ | -------------------- | -------- | ---------------- | ------------------------------- |
| `openrouter` | `OPENROUTER_API_KEY` | 3500 ms  | 17               | 20                              |
| `google`     | `GEMINI_API_KEY`     | 4500 ms  | 13               | 15, for `gemini-3.5-flash-lite` |

- `LLM_MIN_INTERVAL_MS` replaces the interval of each provider. It has no default value.
- An entry with a vendor, such as `google/gemma-4-31b-it:free`, can omit the provider and then means OpenRouter. An
  entry that has no vendor and no known provider stops the app at startup, so a typing error does not go to a provider.
- The app leaves out a model whose provider has no key, and logs the missing variable.
- A key goes only to the base URL of its row, and no `OPENAI_*` variable adds a header. The app replaces the key and its
  URL encoding with `[API key]` in each error. It does not find a part of the key or another encoding.
- A new provider with the chat API of OpenAI is one more row and no other code change.
- To change the models, change `LLM_MODELS` in `.env.example` and in `fly.toml`. A test compares the two files.

### The limits of the providers

| Provider     | Daily limit of the free models                                                      | The count starts again |
| ------------ | ----------------------------------------------------------------------------------- | ---------------------- |
| `openrouter` | 1000 requests for an account with credits ($10 bought one time), or 50 without them | midnight UTC           |
| `google`     | 500 requests for `gemini-3.5-flash-lite`                                            | midnight Pacific time  |

The limit of Google is from a real HTTP 429 on 2026-12-30 at 17:55 UTC, at call 102 of a replay:
"generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite". The eval stopped and marked its result
as partial. No committed result file has this text.

**The app does not know a daily limit from a limit per minute.** Each HTTP 429 gets the same steps:

- **One provider has no requests left.** Each question first sends 2 refused calls to it, with a wait of 30 seconds or
  less between them. Then the model of the other provider answers. The bank still fills, but one model then writes and
  verifies the questions. The refused calls also count for `LLM_MAX_CALLS_PER_RUN`.
- **All models are at their limit.** The run stops at the first question or batch, and the job fails. The queue tries it
  after 30 seconds, 2, 8 and 32 minutes. Each try sends 2 calls or fewer to each model, and the provider can count them.
- **After the last try**, the job has the status `failed`, and the wait of 60 minutes or 6 hours starts. The hourly
  refresh or a guest then queues a new job, with 5 new tries. This repeats until the count starts again, so nobody must
  act.
- Quizzes that are ready do not stop. The annex buildings get their seed questions in the first run.

**The other real errors** are from the Langfuse traces; no committed result file has their text. In the verifier run of
part 2, 1 of 304 calls to Google got HTTP 429 with a limit of 15, and the retry after 12.0 seconds had an output. The
text does not show the period of this limit. This document reads it as one minute. The trace does not show if the delay
came from the header or the body. In the pipeline run of part 2, Google answered one verifier call with HTTP 503, and
the next call to OpenRouter had an output.

### The default models

The default models are the only two that wrote questions for 6 of 6 batches in the [eval](eval.md#the-generators):

| Model                        | As generator, one batch            | As verifier, mean for each question          |
| ---------------------------- | ---------------------------------- | -------------------------------------------- |
| `nemotron-3-ultra-550b-a55b` | about 10 seconds, 6 of 6 batches   | 1.5, 1.4 and 2.1 seconds in parts 1, 2 and 3 |
| `gemini-3.5-flash-lite`      | 3.4 seconds, 6 of 6 batches        | 1.8 and 2.4 seconds in parts 2 and 3         |
| `nemotron-3.5-super-vl`      | above 90 seconds in 5 of 6 batches | 5.6 seconds                                  |
| `nemotron-3.5-lightning`     | above 90 seconds in 6 of 6 batches | 12.9 seconds                                 |
| `gemma-4-31b-it`             | HTTP 429 in each call              | HTTP 429 in each call                        |
| `gemma-4-26b-a4b-it`         | HTTP 429 in each call              | not measured                                 |
| `glm-5.3`                    | HTTP 429 in each call              | HTTP 429 in each call                        |

The free Gemma models on OpenRouter answered HTTP 429 in each try from 00:20 to 00:56 UTC. A second model on the same
provider was thus no protection, and the default chain crosses providers.

### The number of calls

One generator call covers 4 sections and gives 8 questions, and each question needs one verifier call. Harbor Lofts
needs 21 calls and Pine Court needs 25. A run stops after `LLM_MAX_CALLS_PER_RUN` (100) calls and counts as a failed
try. The next try continues with the sections that had no try. A document of 100 sections needs 225 calls, so it needs 3
runs. One job makes about 500 calls before the cool-down. The carry-over has the same limit for each run.

Some sections never get 2 accepted questions. The table `generation_tries` thus stores each section that a run sent to
the models. No section gets a second try before each other section that lacks questions had one. A try that an LLM
failure stopped does not count, but its sections go to the end. After each section had its try, the job succeeds, and
the app asks for the incomplete sections again one day later.

### The longest waits

Each generator call has a timeout of 60 seconds (`LLM_TIMEOUT_MS`), and each verifier call has 30
(`VERIFIER_TIMEOUT_MS`). With two models, one batch needs 2 minutes or less, and one verdict needs 1 minute or less:

| Case                                                            | Wait for the seed questions                                 |
| --------------------------------------------------------------- | ----------------------------------------------------------- |
| No model writes questions                                       | 2 minutes, the first batch                                  |
| The generator uses both models, and no model verifies           | 10 minutes, the first batch: 2 + 8 × 1                      |
| A second building, after a Harbor Lofts run with these timeouts | 34 minutes: 3 × 2 + 18 × 1 = 24 for the first run, then 10  |
| The models answer, but the gates reject the questions           | the end of the run: 24 for Harbor Lofts, 28 for Pine Court  |
| Each model also gives HTTP 429 and a wrong shape                | 58 minutes, the first batch: 2 × 5 + 8 × 2 × 3, in 72 calls |

In the last case, one model uses 4 calls and 2 waits of 30 seconds. This is 5 minutes for the generator (4 × 1 + 2 ×
0.5) and 3 for the verifier (4 × 0.5 + 2 × 0.5). The run reaches 100 calls after 86 minutes, so a second building waits
144 minutes. An operator who cannot accept these waits sets a shorter list or lower timeouts.

## Job queue

The `jobs` table holds the work, and one loop in the Node process runs it. A restart loses no job.

| Job                    | When                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate_questions`   | after a registration, a new document version, a refused retake, or by operations. Also after a retirement or an attempt request that finds fewer than 5 questions |
| `carry_over_questions` | after a new document version                                                                                                                                      |
| `register_building`    | after a boot that cannot download a new URL of `HOUSE_RULES_URLS`. After its last try, the next boot queues it again                                              |
| `refresh_document`     | every `REFRESH_INTERVAL_MINUTES` (60)                                                                                                                             |
| `expire_attempts`      | every 10 minutes. It closes an attempt that is open for `ATTEMPT_TTL_HOURS`                                                                                       |

- A claim gives the job a lease of 60 seconds, and the worker renews it. After a crash, the lease ends and the worker
  takes the job again. Each claim has a number, so an old claim cannot change the job.
- A failed job runs again after 30 seconds, 2, 8 and 32 minutes. Then its status is `failed`.
- A generation job stores each batch. A second run asks only for the sections that lack questions.
- On `SIGTERM`, the app waits 10 seconds or less for the job. Then it returns the job to the queue.

## Document versions

The app downloads each document again. A new text makes a new version, and a job checks each active question:

| Change in the section of the question                                  | Result                                                                    |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| None                                                                   | The question stays, with its ID and its statistics. No LLM call           |
| Another rule below the same heading                                    | The question must pass gates 2, 3 and 5 on the new text                   |
| The heading changed, the rule is the same                              | The question must pass gates 2, 3 and 5 in the section that has the quote |
| A stored rule has another text, for example a new exception at its end | The app retires the question with the reason `rule_changed`. No LLM call  |

- If the verifier disagrees, the app also retires the question.
- If the verifier gives no answer or an answer that is not clear, the question stays active but outside new quizzes. The
  job runs again, 5 times in 43 minutes. After the cool-down, the recurring refresh queues it again.
  - This has no end if each answer is not clear. The front desk page shows the job with its last error, but the list of
    questions does not have the question.
  - The question keeps its prompt and its fact, so the generator cannot write a new question about the same fact.
- An attempt in progress stays on its version.
- If the download fails or the document is above a limit, the stored version stays in use.
- A question on an unchanged section gets no new check, so a stricter gate does not remove it. Operations can retire it.

### The limits of a document

The app does not control the house rules, and a small hostile document must not block the process. The app rejects a
document above a limit with 422 `source_rejected`. The limits of characters apply before and after Unicode
normalization.

| Limit                                           | Value  | Largest value in the annex files | Reason                                                                      |
| ----------------------------------------------- | ------ | -------------------------------- | --------------------------------------------------------------------------- |
| Size                                            | 200 KB | 3.2 KB                           | It bounds the memory for the download                                       |
| Sections                                        | 100    | 11                               | Each section costs LLM calls                                                |
| Characters in the title or in a section heading | 200    | 45                               | Each question stores its section heading, and each invite shows the title   |
| Rules in a section                              | 500    | 8                                | Each quote is compared with each rule of its section                        |
| Characters in a rule                            | 2000   | 167                              | A question stores the complete rules, and each answer of a guest shows them |

- A rule is one sentence, one list item or one table row. A list item includes the introductions of its lists, and a
  table row includes the header row and the introduction of the table.
- The app never divides a sentence at the end of a line, because one part can lose the "not". Only a fenced code block
  above the limit is divided, and each of its lines is a rule.
- The parser uses the title and the level of the first heading below it. It knows no section names, so other buildings
  work with no code change.

### The URL of a building

The URL identifies a building. When the file moves, call `PUT /api/buildings/:slug/source` first, and then change
`HOUSE_RULES_URLS`. In the other order, the next boot makes a second building. A building remembers its former URLs, so
a restart between the two steps returns the same building. No other building can use a former URL.

After a move back to a former URL, the building releases the URL that it leaves. A registration of the released URL then
makes another building. A restart does the same if `HOUSE_RULES_URLS` also has another URL of the first building.

## Question strategies

A strategy decides which text the generator receives and which questions a quiz selects. `QUIZ_STRATEGY` sets the
default for a quiz, and `POST /api/attempts` can name another one.

| Name               | The generator receives                      | The quiz selects                                          |
| ------------------ | ------------------------------------------- | --------------------------------------------------------- |
| `by_section`       | each section that lacks questions           | questions from many sections, in document order           |
| `by_risk`          | the 8 sentences with the highest risk score | the questions with the highest risk, the highest last     |
| `by_past_mistakes` | the rules that guests missed most           | the questions that guests miss most, the most missed last |

- The risk score is a list of patterns in `src/domain/risk.ts`: safety, the end of the stay, towing, money and
  prohibitions.
- Without statistics, `by_past_mistakes` generates nothing, and the quiz uses `by_section`.
- A new strategy changes `src/generation/strategies.ts`, `src/domain/selection.ts` and the texts in
  `web/src/desk/questions-page.tsx`. The typecheck reports each missing entry. The database needs no migration.

**Retakes.** A retake excludes each question with a fully right answer and each other question on the same fact. If
fewer than 5 questions remain, the app refuses the retake with `503` and queues a job that writes more. The code is
`retake_not_ready`, or `bank_too_small` if the bank itself has fewer than 5 questions.

## Scoring

The [README](../README.md#scoring) has the formula. The literal reading of the brief has no penalty:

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

- The guest pages explain the penalty.
- The API rounds down, so a failed score never shows as 70%.
- The weight makes the order important. With one wrong answer in 6, the score is 87.0% if the first answer is wrong and
  79.1% if the last answer is wrong.
- **A void question**, which operations retired before the submit, leaves both sums. The other questions keep their
  weights. If each question is void, the submit returns `409` with the code `attempt_void`, and the attempt does not
  count toward `MAX_ATTEMPTS`. A question with the reason `rule_changed` is not void, because an open attempt stays on
  its version.

## Data rules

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

- A unique index permits one open attempt for each guest.
- The app stores the SHA-256 of each applied migration, and it does not start if an applied file changed. If you have a
  local database file from an older version of this repository, delete it.
- SQLite cannot change a constraint of a table, so a migration builds the table again. The file starts with `PRAGMA
  legacy_alter_table = ON`. The app turns the foreign keys off for the file, checks all references before the commit,
  and undoes the migration if one is broken.
