# Pentice pre-arrival quiz

The app turns the house rules of a building into a quiz that a guest takes before arrival. An LLM writes the questions
in the background, and each one must pass five gates before it enters the question bank. A quiz uses only this bank, so
no LLM call occurs in the request path of a guest.

![The front desk page with the most missed rules and the guests](docs/screenshots/desk-guests-desktop.png)

More detail: [design](docs/design.md), [eval](docs/eval.md), [the flow as HTTP calls](docs/flow.http) and
[screenshots](docs/screenshots/). A stubbed model wrote the data in the images.

## CHANGE 1: RULE UPDATES

This branch adds one requirement: "The building now updates its house rules every week. A guest who already got the
pre-arrival message must get an update only if a rule that affects their stay changed."

The approach in 5 lines:

1. The app records which version of the house rules each booking got, and diffs it against the current one, rule by rule.
2. A booking holds its stay dates and three facts (car, pet, children); a model suggests who each changed rule is for, and a person decides.
3. A guest gets an update only if the stay is not over and a changed rule applies to them; an unknown fact gets the update.
4. The update is the old text and the new text in a fixed template: a notice on the guest's page, and a text that the front desk copies and sends.
5. Each update is recorded with the exact list that the guest saw, so a retry sends nothing twice and a later change gives a new update.

| The guest notice                                                                 | The front desk                                                                                |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| ![The notice of two changed house rules](docs/screenshots/guest-rule-notice.png) | ![The block "Rule updates" at the front desk](docs/screenshots/desk-rule-updates-desktop.png) |

Fixture data made these two images.

**How to see it.** Run `npm run demo`, which reads the two files in `house-rules/` at each refresh.

1. At `/desk`, create a link with "Car: Yes" and a second link with "Car: No".
2. Change the parking price in `house-rules/house-rules-harbor-lofts.md`.
3. In the block "Rule updates", select "Read the house rules now".
4. The change shows in "To review". Select "Guests with a car" and "Approve".
5. Only the first booking is in "Ready to send", and only its link shows the notice.

The same flow as HTTP calls is at the end of [`docs/flow.http`](docs/flow.http). Undo the change of the file before
you run the tests, because one test compares the two files with the annex of the challenge.

**Where to start reading.** Three files hold the core:

- [`src/domain/rule-changes.ts`](src/domain/rule-changes.ts): the diff of two versions, rule by rule (`compareRules`).
- [`src/rule-updates/previews.ts`](src/rule-updates/previews.ts): who gets an update, with the five filters.
- [`migrations/003_rule_updates.sql`](migrations/003_rule_updates.sql): the bookings, the chain of deliveries, and the
  audience decisions.

**Assumptions.**

- The app cannot see the dispatch of the pre-arrival message, because operations sends it. So the first invite of a
  booking stands for the dispatch, and the record says that it is assumed.
- A guest who never opened the link also sees the notice. The pre-arrival message can contain rule text, so that guest
  can know an old rule.
- "A rule that affects their stay" has two parts: the stay is not over in the time zone of the building
  (`America/Chicago` by default, one value for each building), and the audience of the rule includes the booking. The
  dates decide this, so a link that a person turned off does not end a stay. A booking without a departure date counts
  as a stay while it has an active link, and for 30 days after its arrival date.
- An update waits for the review of a person. A fast wrong update is worse than a slow correct one. Example: "Pets are
  not allowed, except registered service animals" looks like a pet rule, but each guest must know it.
- A change of format, order, title or introduction is no change. A capital letter is a change, because a rule can hold
  the name of a Wi-Fi network. The text of inline code stays as written, so a changed door code is a change.
- A person approves a rule with its section heading. A changed heading gives no update by itself, but its rules go back
  to the review before a guest sees the new heading.
- An approval belongs to the exact text that the person saw: the rule, its heading and its paragraph. If the house
  rules change while the page is open, the server refuses the approval, and the page shows the new list.
- A building keeps the name that it got at registration. A later change of the document title does not rename it, so
  the title cannot put text into the update that no person saw.

**How it decides.** [`previews.ts`](src/rule-updates/previews.ts) calculates the pending updates at read time from
four things: the versions, the deliveries, the booking facts and the audiences. The app stores no pending state, so
the list cannot disagree with its data. [`rule-changes.ts`](src/domain/rule-changes.ts) compares two versions with a
pure function. [`003_rule_updates.sql`](migrations/003_rule_updates.sql) has the new tables. A delivery row never
changes, and each booking has one chain of deliveries.

The house rules come from a remote file, so the comparison has limits: 700 rules and 150,000 characters for one
version, and 50 versions in use for one building. Above them, the front desk says so, and the bookings of that version
get no update. The app keeps the result of a comparison in memory, because a version never changes. The shown text has no control characters, and no
value can add a line to the copied text.

**The model.** After a new version, a job asks a model for the audience of each rule in the review list. Code keeps a
suggestion of "car", "pet" or "children" only if the rule or its heading has a word of that subject. The front desk
shows the result as "Suggested", and a person approves or changes it. Without an API key there is no suggestion, and
the flow is complete.

`npm run eval -- --audiences` measures the suggestions on the 77 rules of the two annex files
([`eval/audiences.json`](eval/audiences.json)). 13 of these rules have a subject, and 6 are traps: a rule for each guest
that has a word of a subject. The runs of 1 January 2027, each with 3 calls, are in [`eval/results/`](eval/results/):

| Model                                   | Correct  | Wrong | No suggestion | Traps  |
| --------------------------------------- | -------- | ----- | ------------- | ------ |
| `google:gemini-3.5-flash-lite`          | 76 of 77 | 1     | 0             | 5 of 6 |
| `nvidia/nemotron-3-ultra` (free), run 1 | 37 of 77 | 0     | 40            | 4 of 6 |
| `nvidia/nemotron-3-ultra` (free), run 2 | 77 of 77 | 0     | 0             | 6 of 6 |

- The one wrong suggestion is "Pets are not allowed, except registered service animals with documentation sent before
  arrival", which the model gave to the guests with a pet. Harbor Lofts accepts no pets, so no booking there has a pet,
  and nobody would get a change of this rule. This is the reason for the decision of a person.
- In run 1 of the free model, one call reached the timeout of 60 seconds, so 40 rules got no suggestion. The form then
  has no selection for them.
- Three runs are a small sample. They show that the suggestion is useful, not that it is safe without a person.

**Not in this branch.**

| Not built                                           | Reason                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The dispatch of the update                          | The app sends no message today. The copied text has a record with an ID, which an automatic sender gives to the provider                                                                                                                                                                                           |
| A rule for a date or a day of the week              | "The pool is closed on Tuesdays" goes to each future stay, also to a stay from Wednesday to Friday                                                                                                                                                                                                                 |
| A rewording with the same meaning                   | It gives an update. A person sees it in the review, but cannot mark it as "no update" yet                                                                                                                                                                                                                          |
| A fact or an audience that changes after a delivery | The app records a delivery as a version, not as a list of rules. The guest selects "Got it", and then the front desk adds a car or makes an audience wider. The earlier change does not come back. The next step is to record the rules that each booking was told, and to compare that set with the current rules |
| A copy that the app cannot mark as sent             | The list grew after the copy, so the person discards the copy. The next text repeats the rules that the guest already got                                                                                                                                                                                          |
| The same sentence in two sections                   | It is one rule with one audience, and its place is not in its key. A change that only moves it gives no update. If "Open until 8:00 PM" below "Pool" becomes a sentence that "Gym" already has, that is also no update                                                                                             |
| A section with a new name                           | If a rule also changes below it, the update shows a new rule below the new name and a rule that is gone below the old name. The app does not join them, because two headings can be two subjects                                                                                                                   |
| A subheading                                        | The name of a section has no subheading. Below "### Pool" in "Amenities", the update says only "Amenities"                                                                                                                                                                                                         |
| A rule only for guests who have not arrived         | A new check-in time also goes to a guest who is in the building                                                                                                                                                                                                                                                    |
| Facts that a booking does not have                  | Smoking, visitors. These rules go to each guest                                                                                                                                                                                                                                                                    |
| The paragraph around a rule                         | The notice shows it as "In full", and the copied text has it for a new or changed rule. A sentence that moves into the paragraph of an approved rule shows there without its own approval                                                                                                                          |
| A very large list for the front desk                | Each ready booking repeats its changes. Many bookings with one approved change of hundreds of rules make a large answer                                                                                                                                                                                            |

## HOW TO RUN

You need Node 26 or later. You do not need an API key.

```sh
npm ci
npm run build
npm run demo
```

The demo registers the two buildings of the challenge. It prints the address of the front desk and a new operations
token. Create a quiz link at the front desk, then open it in another tab. Without an LLM key, the app uses the reviewed
questions in `seed/`. The demo is for one machine only.

To run with your own values, copy `.env.example` to `.env`, set `OPS_TOKEN` (16 characters or more) and
`HOUSE_RULES_URLS`, and run `npm start`.

**One LLM key is sufficient**: `OPENROUTER_API_KEY` or `GEMINI_API_KEY`. The app leaves out the model of the other
provider, so one model then writes and verifies the questions, without a fallback model.

| Command                                | Function                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `npm run lint` and `npm run typecheck` | static checks                                                                                  |
| `npm test`                             | all tests, with a fake LLM and no network                                                      |
| `npm run dev` and `npm run dev:web`    | the server and the pages with a reload. Open `http://localhost:5173/desk`                      |
| `npm run eval`                         | the live eval of the models, with real calls. See [docs/eval.md](docs/eval.md#the-experiments) |
| `docker build -t pentice-quiz .`       | the production image                                                                           |

## ASSUMPTIONS

The brief does not decide these points. The app assumes them:

1. **The guest has no account.** Pentice sends a link, and the link identifies the booking. The guest types nothing.
2. **A failed quiz does not stop the check-in.** The front desk uses the result to brief the guest on the missed rules.
3. **The quiz is open book.** A guest can read the house rules before and during the quiz. The purpose is that the
   guest knows the rules at arrival, and a guest who reads them to answer has learned them.
4. **A wrong choice on a question with several answers takes points away.** The literal reading of the brief has no
   penalty, and then a guest who selects all four options gets full points. [Scoring](#scoring) has the formula.
5. **A guest passes with 70% or more**, has 3 attempts, and a quiz has 6 questions. All three are configuration.
6. **The house rules change at most each week, and many guests read one version.** So a model writes the questions
   when the text is new, and no guest waits for a model. An open quiz keeps its questions, but a question that the app
   retired because its rule changed does not count.
7. **The rules are a public Markdown file in English**, with one title and section headings, as the two annex files.
8. **A free model is slow, can fail and has a daily limit.** So each model output is checked, and a reviewed seed bank
   exists for the two annex files.
9. **One machine is sufficient for the writes.** A guest takes the quiz one time before arrival, and a quiz is a few
   small writes. SQLite on one machine does this work for many buildings.
10. **The most missed list counts only the first attempt of each guest**, because a retake has seen the answers.

## NOT BUILT

| Not built                                                                                                                                                                    | Why                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A connection to a reservation system. Operations creates each invite, and nobody sends the link by SMS or email                                                              | The brief gives no reservation system. An invite route and the front desk page are sufficient to run the complete flow                                                                                                                                      |
| Accounts for the staff, and a record of who retired a question                                                                                                               | The brief has no staff model. All operations routes pass one check, `requireOpsToken`, so a login replaces this one function, and a new column records the staff member                                                                                     |
| A rate limit for the routes of the app                                                                                                                                       | An invite token has 128 random bits, so nobody can guess a link. A rate limit is necessary before public traffic                                                                                                                                            |
| Languages other than English                                                                                                                                                 | The two annex files are in English. The number gate reads English number words and time formats                                                                                                                                                             |
| A check for an answer that leaves out a condition. Example: the rule says that late check-out costs $50 "subject to the next arrival", and the stored answer says only "$50" | The verifier model does not see this error. I tested two changes to the verifier on 120 real questions. No change caught the error without the loss of good questions, so I kept the verifier as it was. A person retires such a question at the front desk |
| A retake that prefers the questions that the guest did not see. A question with a mistake can return                                                                         | It changes the selection of a quiz and its tests. It is a next step                                                                                                                                                                                         |
| Tests in Safari and Firefox, with a screen reader, and under load                                                                                                            | The pages were checked in Chrome only, by script                                                                                                                                                                                                            |

[Limits](#limits) has the known weak points of the parts that exist. [Next steps](#next-steps) has the order of work.

## AI LOG

I built this with Claude Code. The app itself does not call Claude: it uses the two free models of the default
configuration.

**The process:**

1. **Architecture.** I decided the architecture in a conversation with Claude, and reviewed the written plan.
2. **Adversarial review of the plan.** I gave the plan to an agent on a GPT model and asked it to attack the plan. I read
   its suggestions, gave them to Claude, and reviewed the plan again. This changed the build order, the check of old
   questions after a rule change, and the score of a guest who selects all options.
3. **Implementation.** In Claude Code, one Claude Opus 5.6 agent wrote each step from a written brief with completion
   checks.
4. **Adversarial code review, security review and QA.** After each phase, a new agent without the context of the author
   reviewed the changes. Other agents did a security review and tested the pages in a browser. They reported more than
   150 findings, and I decided for each one: correct it, or record it as a limit.
5. **Eval.** Claude Opus 5.6 wrote the blind labels of the 120 pipeline questions. I decided each entry where the label
   and the stored answer differed, and what counts as a wrong question.

**My decisions against a proposal of the AI:** SQLite and not Postgres, a durable job queue and not a job in the
process, and an invite link and not a booking code that the guest types.

**Where the AI was wrong:**

- **It proposed Postgres** as the choice "without shortcuts". One SQLite file is sufficient for the writes of a quiz, so I refused.
- **It designed a verifier that writes evidence** for each option. The replay showed no clear gain and a loss of good
  questions, so the app does not use it. [The experiment](docs/eval.md#experiment-a-verifier-that-writes-evidence) has
  the numbers.
- **It reported that the verifier rejected a real wrong question.** The question was acceptable, and I corrected the
  label. The true result is 0 of 4.
- **The author agent made regressions that the review agent found.** For example, a repair request could change a
  rejection into an acceptance, and a rule with a new exception did not retire its question.
- **The first run of the CI failed** on a test that depended on timing. The test passed on the machine of the author.

## TIME SPENT

About 4 to 5 hours of my own attention, on three days from 28 to 30 December 2026:

| Part                                                         | Time             |
| ------------------------------------------------------------ | ---------------- |
| Planning and architecture review                             | about 1.5 hours  |
| Instructing the agents for the first implementation          | about 30 minutes |
| Reviewing, improving, checking the evals, tuning and testing | about 2.5 hours  |

The agents worked for much longer: the session has activity in about 20 clock hours. In most of that time an agent wrote
code or ran a review, and I did other work.

## ARCHITECTURE

![Architecture: the guest and the front desk call the API, and only the job worker calls a model](docs/architecture.svg)

- **The API** selects the questions from the bank, saves each answer and calculates the score. An LLM failure cannot
  stop a quiz that is ready. Before the submit, no response of the quiz contains a correct option or a quote.
- **The job worker** downloads the house rules each hour and makes the LLM calls. The queue is a SQLite table, so a
  restart loses no job.
- **A changed document** makes a new version. The app checks each question against the new text, and retires it if its
  rule changed. A question without a verdict stays outside new quizzes, and the job tries again. In an open attempt, a
  retired question is void.
- **The parser** knows no section names, so another building needs no code change.
- **`src/domain/`** has pure functions: the parser, gates 1 to 4, the scoring and the selection.
- There is no agent framework and no ORM. The app calls the LLM API directly and uses plain SQL.

[docs/design.md](docs/design.md) has the folders, the job queue, the document versions and the question strategies.

## THE FIVE GATES

The app does not trust the output of a model. Zod checks its shape, and the gates check its content. The document text
goes between tags with a random name, and the prompt says that it is data. Each question of an LLM passes the gates in
this order:

| Gate         | Check                                                                                                   | Cost         |
| ------------ | ------------------------------------------------------------------------------------------------------- | ------------ |
| 1. Schema    | 4 different options, 1 to 3 correct, a section that exists                                              | none         |
| 2. Grounding | each quote is a verbatim part of the section. The app then stores the complete sentences around it      | none         |
| 3. Numbers   | each number, price and time of a correct option is in the quoted rule, and of the prompt in the section | none         |
| 4. Duplicate | the bank has no question with the same prompt or the same fact                                          | none         |
| 5. Verifier  | a second LLM call answers the question from the section and selects exactly the same options            | one LLM call |

- **The verifier does not see the stored answer.** It returns only the list of the correct options, and the app compares
  this list with the stored answer.
- **The gates fail closed.** One option more or less, or no valid answer, rejects the question. The app does not ask a
  second time after a valid answer.
- The app stores each rejected question with its gate and the reason, and the front desk page shows them.
- The seed questions pass gates 1 to 4. A person reviewed them.

[Details of the gates and the rules for options](docs/design.md#the-five-gates)

## LLM TIMEOUT AND FALLBACK

A generator call has a timeout of 60 seconds, and a verifier call has 30. Each step runs only if the previous one fails:

1. The first model. A wrong shape gets one repair request, and HTTP 429 gets one more try after 30 seconds or less.
2. The next model, on another provider. The default list is Nemotron 3 Ultra on OpenRouter, then Gemini 3.5 Flash-Lite
   on Google AI Studio. The verifier uses the reverse order.
3. The reviewed seed questions, if the bank has fewer than 5 questions. They exist for the two annex files only.
4. The job queue. It tries 5 times in 43 minutes, then waits 60 minutes, or 6 hours if the bank has 5 questions or more.
5. `503` with `Retry-After`. The guest page says that the quiz is not ready.

**The longest wait** for the first seed questions is 2 minutes if no model writes, and 10 minutes if no model verifies.
It is 58 minutes if each model also answers HTTP 429 and a wrong shape.

**The free tiers have daily limits**: 500 requests for the Google model, and 1000 on OpenRouter for an account with
credits. If one provider has no requests left, the other one continues. If both have none, the queue tries again until
the count starts again. [Details of the chain, the limits and the waits](docs/design.md#the-fallback-chain)

## THE FIVE DECISIONS

1. **What happens with a question that the house rules do not support?** A gate rejects it before a guest sees it. If a
   wrong question passes the gates, operations retires it with a reason. New quizzes and the statistics then exclude it.
   Past scores do not change. In an open attempt, the question is void: it needs no answer and has no weight. The same
   applies to a question that the app retires because its rule changed. If 80% of 5 or more guests miss a question, the
   front desk page asks a person to check the question itself.
2. **What does "passed" mean?** A final score of 70% or more (`PASS_THRESHOLD`). A guest who fails can still check in.
   Each guest with a missed rule has the mark "Brief at check-in", also a guest who passed. A rule stays missed until
   the guest answers its question fully right in a later attempt.
3. **Can a guest take the quiz again?** Yes, 3 submitted attempts are the maximum (`MAX_ATTEMPTS`). A retake never
   repeats a fact that the guest knows. The front desk sees the score of the latest attempt.
4. **What is immutable?** The questions, options, order, correct answers, weights and threshold freeze when the attempt
   starts. The answers and the score freeze at the submit. SQLite triggers enforce this. There are two exceptions before
   the submit: a retired question becomes void, and the formula is code, so a new deployment applies to open attempts.
5. **What is the most-missed list for?** The front desk briefs each arriving guest on the top two rules, and on the
   rules that this guest missed. If a rule stays at the top, operations writes it again in the house rules. The list
   counts first attempts only, because a guest on a retake has seen the answers. A rule with fewer than 5 answers
   (`MISSED_MIN_ANSWERS`) comes after the others.

## SCORING

```text
points      = 4 × max(0, correct options found / correct options - wrong options selected / wrong options)
weight      = 1.1 ^ position            the first position is 0
final score = sum(weight × points) / sum(weight)
passed      = final score / 4 >= 0.7
```

**The penalty for wrong options is a decision.** The literal reading of the brief has no penalty, so a guest who selects
all four options gets full points. The app gives 0 points for this. To use the literal reading, remove the second share
from one line of `scoreAnswer` in `src/domain/scoring.ts`. [A table compares the two](docs/design.md#scoring).

A quiz with 6 questions, where question 3 is wrong and question 5 is half right:

| Question        | 1   | 2   | 3    | 4     | 5     | 6     | Sum    |
| --------------- | --- | --- | ---- | ----- | ----- | ----- | ------ |
| Points          | 4   | 4   | 0    | 4     | 2     | 4     |        |
| Weight          | 1   | 1.1 | 1.21 | 1.331 | 1.464 | 1.611 | 7.716  |
| Weight × points | 4   | 4.4 | 0    | 5.324 | 2.928 | 6.442 | 23.094 |

The final score is 23.094 / 7.716 = 2.993 of 4. That is 74.8%, so the guest passes.

## EVAL

The eval measures how many wrong questions reach a guest, and how many good questions the gates lose. It has these sets:

| Set              | Files                                          | Cases | Expected result                         |
| ---------------- | ---------------------------------------------- | ----- | --------------------------------------- |
| Bad set          | `eval/bad-set.json`, `eval/context-traps.json` | 56    | the gate that the case names rejects it |
| Hard cases       | the part of the bad set for the verifier       | 34    | the verifier rejects it                 |
| Paired questions | `eval/pairs.json`                              | 35    | the verifier accepts it                 |
| Seed questions   | `seed/`                                        | 36    | the verifier accepts it                 |

**The two default models as verifiers**, 3 runs of the complete set. The interval is for the worst run:

| Measure                                         | Nemotron 3 Ultra        | Gemini 3.5 Flash-Lite   |
| ----------------------------------------------- | ----------------------- | ----------------------- |
| Wrong questions caught, mean, and 95% interval  | 96%, 81% to 98% (32/34) | 95%, 81% to 98% (32/34) |
| Good questions rejected, mean, and 95% interval | 0%, 0% to 8% (1/70)     | 0%, 0% to 5% (0/67)     |

**The complete pipeline**, with a label for each question. After the first two runs, both prompts and gate 3 got new
rules:

| Measure                                    | Before, 2 runs | After, 1 run      |
| ------------------------------------------ | -------------- | ----------------- |
| Questions that passed gates 1 to 4         | 80             | 40                |
| Wrong questions, and 95% interval          | 4, 2% to 12%   | 0, 0% to 9%       |
| Wrong questions that the verifier rejected | 0 of 4         | no wrong question |
| Good questions that the verifier rejected  | 0 of 73        | 0 of 37           |

- **All results are from one day**, 2026-12-30. The two intervals overlap, so they do not prove a lower rate.
- **A model wrote the blind labels**, Claude Opus 5.6. The owner decided the entries with a different answer, and did
  not read all others.
- **The verifier rejected 0 of the 4 real wrong questions.** The cases of the set are easier than real errors.
- **A replay sent the 120 real questions to each verifier again**, one time. Both rejected 0 of the 4 wrong ones. Gemini
  rejected 0 of the 110 good ones, and Nemotron rejected 1.
- **A verifier that writes evidence showed no clear gain**, so gate 5 keeps the simple output. [The
  experiment](docs/eval.md#experiment-a-verifier-that-writes-evidence) has the numbers.

**Options to make gate 5 reject more wrong questions**, from the smallest change:

| Option                                           | Cost                                             | Evidence                  |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------- |
| The verifier looks for a counterexample          | one prompt line                                  | one replay, see below     |
| Both models verify, and one disagreement rejects | one more call for each question                  | not measured              |
| A stronger model for gate 5 only                 | about 50 short calls for each new text, not free | not measured              |
| The verifier checks each condition of the rule   | 2 or 3 more calls for each question              | not measured              |
| A rule in code for one error kind                | no call                                          | gate 3 rejects 2 of the 4 |

- **A counterexample is a case** in which a guest does what the option says and the rule says another thing. With this
  line, Nemotron rejected 2 of the 4 and no good question. Gemini rejected 1 of the 4 and 1 good question.
- **No option is in the app.** [The test of the first one](docs/eval.md#test-a-prompt-line-that-asks-for-a-counterexample)
  ran one time, and the two models did not agree.
- **No verifier solves an ambiguous rule text.** A person retires such a question at `/desk`, and the case goes to the
  bad set.

[The method and all results](docs/eval.md)

## DATA MODEL

![Data model: the tables and the links between them](docs/data-model.svg)

An arrow points to the "many" side. The drawing does not show each link: a question also belongs to a building, an
attempt is fixed to one document version, and a row of `generation_tries` belongs to a generation run.

The schema is in [`001_init.sql`](migrations/001_init.sql), [`002_jobs.sql`](migrations/002_jobs.sql) and
[`003_rule_updates.sql`](migrations/003_rule_updates.sql). The drawing does not show the tables of the rule updates. A document
version and the content of a question never change. SQLite triggers hold the rules on old data, so a bug in the
TypeScript code cannot change a past result. [The list of the rules](docs/design.md#data-rules)

## API

Each error has the shape `{ "error": { "code", "message", "details"? } }`. The guest routes need the invite token, and
the routes of operations need the operations token.

| Route                                             | Token      | Function                                                      |
| ------------------------------------------------- | ---------- | ------------------------------------------------------------- |
| `GET /api/invite`                                 | invite     | building, state of the quiz, attempts that remain             |
| `GET /api/rules`                                  | invite     | the house rules: the title, the introduction and the sections |
| `POST /api/attempts`                              | invite     | start, continue, or `{ "retake": true }`                      |
| `GET /api/attempts/:id`                           | invite     | questions and answers. After the submit, also the result      |
| `PUT /api/attempts/:id/answers/:position`         | invite     | save or replace one answer                                    |
| `POST /api/attempts/:id/submit`                   | invite     | calculate the score                                           |
| `GET` and `POST /api/buildings`                   | operations | list the buildings, or register a URL                         |
| `POST /api/buildings/:slug/refresh`               | operations | read the house rules now                                      |
| `PUT /api/buildings/:slug/source`                 | operations | change the URL of the house rules                             |
| `GET` and `POST /api/buildings/:slug/invites`     | operations | list the invites, or create one                               |
| `POST /api/invites/:id/revoke`                    | operations | turn off a link                                               |
| `GET /api/buildings/:slug/attempts`               | operations | the guests with their results, in pages                       |
| `GET /api/buildings/:slug/missed-questions`       | operations | the most missed questions and sections                        |
| `GET /api/buildings/:slug/questions`              | operations | the question bank, and each retired question with its reason  |
| `POST /api/questions/:id/retire`                  | operations | retire a question with a reason                               |
| `GET` and `POST /api/buildings/:slug/generations` | operations | the runs in pages, or start one with a strategy               |
| `GET /api/buildings/:slug/bookings`               | operations | the bookings with their stay dates and facts                  |
| `PUT /api/buildings/:slug/bookings/:guestRef`     | operations | change the stay dates and the facts of a booking              |
| `PUT /api/buildings/:slug/time-zone`              | operations | change the time zone of a building                            |
| `GET /api/buildings/:slug/rule-updates`           | operations | the changes to review, the updates to send, the sent updates  |
| `POST /api/buildings/:slug/rule-audiences`        | operations | decide who gets each changed rule                             |
| `POST /api/buildings/:slug/rule-updates/handoffs` | operations | record the update text that a person copies                   |
| `POST .../handoffs/:id/sent`, `.../discard`       | operations | mark a copied text as sent, or discard it                     |
| `POST /api/rule-changes/seen`                     | invite     | the button "Got it" on the notice of changed rules            |
| `GET /api/jobs`                                   | operations | the queue. Filters: `status` and `building`                   |
| `GET /healthz`, `GET /readyz`                     | none       | the process is alive, and the database answers                |

## LIMITS

- **No code can prove that an answer is correct.** The app checks that a quote is in the section, but not that it proves
  the option. The verifier reads one section, so it does not find a contradiction in another one.
- **The verifier alone is a weak protection against real errors.** It rejected none of the 4 known wrong questions in
  the pipeline runs and in the replay. Code in gate 3 now catches 2 of them.
- Two questions on one fact with different quotes or option texts can pass gate 4.
- The app writes no question on text between the title and the first section heading.
- Gate 3 rejects a prompt with a number that is not in the section, for example "You arrive with 3 friends". The number
  gate and the pages are in English only.
- A person who has the link can answer the quiz. All staff members use one operations token, so the app does not record
  who retired a question.
- Operations creates each invite, because the app has no connection to a reservation system.
- One SQLite file permits one machine. The app has no rate limit for its own routes.
- The address check of a source URL and the connection use separate DNS lookups.
- With an LLM key, a retake that has too few questions starts a generation job, and the guest tries again later.
  Without a key, the seed bank limits the retakes. Harbor Lofts has 19 questions and Pine Court has 20. The app can
  refuse the third attempt after 3 retired questions at Harbor Lofts, or 4 at Pine Court.
- The daily limits of the free tiers can stop the generation and the eval until the next day.
- The demo on Fly.io ran one generation for each building and one guest flow through the API. Nobody tested it under
  load.

## NEXT STEPS

1. Measure the options for gate 5 of the eval section on more than one day. Adopt the first one that rejects a dropped
   condition and loses no good question.
2. Make a retake prefer the questions that the guest did not see. At present a question with a mistake can return.
3. Do a second complete run on another day, and let a person write the labels.
4. Decide what to do with ambiguous rules, such as "Between quiet hours". No verifier run solved this.
5. Compare numbers in the key of a fact, so that gate 4 finds "2 m" and "2.0 m".
6. Keep a holdout set of labeled questions that nobody uses to change a gate or a prompt.
7. Create invites from the reservation system, and send the link by SMS or email.
8. Give each staff member an account, and add a rate limit.
9. Move to Postgres when one machine is not sufficient.

## DEPLOYMENT

The app is one Node process and one SQLite file. It runs on each host that has Docker or Node 26, and a disk that stays.

**What the host must give:**

- **One machine that stays on.** The job worker runs in the server process, and one SQLite file permits one machine.
- **A disk that stays** for the file of `DATABASE_PATH`. In the image, the path is `/data/quiz.db`.
- **The variables of `.env.example`.** Set `OPS_TOKEN` and `PUBLIC_BASE_URL`. `HOUSE_RULES_URLS` and one LLM key are
  optional: without them, add each building at `/desk`, and the app uses the seed questions.
- **The stop signal `SIGTERM`**, so that a running job can end. `/healthz` and `/readyz` are the health checks.

**With Docker:** `docker build -t pentice-quiz .` makes the image. It listens on port 3000 and keeps its data in `/data`.
The container starts as root, gives `/data` to the user `node`, and then runs the app as `node`.

**Without Docker:** `npm ci`, `npm run build` and `npm start`. Node runs the TypeScript files of the server directly.
Only the pages have a build step.

**Fly.io has a complete configuration** in `fly.toml`: one machine, a volume at `/data` and the two health checks.

1. `fly apps create <name>` creates the app. Put the same name in `fly.toml` and in `PUBLIC_BASE_URL`.
2. `fly volumes create quiz_data --region iad --size 1` creates the volume.
3. `fly secrets set` sets the secrets that `fly.toml` names.
4. `fly deploy --ha=false` builds the image and starts the machine.

**The demo** runs on Fly.io at <https://pentice.villaca.xyz>:

- It reads the two house-rules files from this repository. On 30 December 2026 its first generation accepted 18
  questions for Harbor Lofts and 20 for Pine Court, with no seed question.
- The guest page needs an invite link, and `/desk` needs the operations token. The author gives both.
- It gets its model lists as Fly secrets: the same two models through the paid route of OpenRouter, so the free daily
  limits do not stop it. `fly.toml` keeps the free versions.

**Versions:** `node:sqlite` has the stability level "1.2 - Release candidate" in Node 26. `@langfuse/otel` 6 needs
`@opentelemetry/sdk-node` below version 0.300.
