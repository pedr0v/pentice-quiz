# Eval

The eval answers two questions: how many wrong questions reach a guest, and how many good questions the gates lose. The
[README](../README.md#eval) has the summary. [`eval/results/`](../eval/results/README.md) has the committed files.

## The labeled sets

| Set              | Files                                          | Cases | Expected result                                      |
| ---------------- | ---------------------------------------------- | ----- | ---------------------------------------------------- |
| Bad set          | `eval/bad-set.json`, `eval/context-traps.json` | 56    | the gate that the case names rejects it              |
| Hard cases       | the part of the bad set for the verifier       | 34    | the verifier rejects it                              |
| Paired questions | `eval/pairs.json`                              | 35    | the verifier accepts it                              |
| Seed questions   | `seed/`                                        | 36    | the verifier accepts it. A person reviewed each one. |

- **Gates 1 to 3** run on the bad set in `npm test`. They stop 22 of the 56 cases. The authors wrote 32 of the other 34
  to pass these gates, so this number does not show how often the verifier is necessary.
- **The seed bank** has 39 questions. The eval leaves out the 3 that repeat a paired question of the same building.
- **A pair** is a hard case and the nearest correct question on the same rule. For example, 8:00 AM is a wrong answer to
  "What time does the pool open on Mondays?", but it is correct for Tuesdays. A verifier that rejects each question has
  a perfect `catch_rate` and a `pair_accuracy` of 0%.
- **33 of the 34 hard cases have a pair.** `between-quiet-hours` has none. The 2 other pairs belong to cases that gate 3
  rejects, so the verifier gets them only as good questions.
- **Most pairs change one detail.** 4 of the first 12 change more: the building of two pairs, the material of one and
  the prompt of one. Each pair has a note that says why its question is correct.

| `origin`    | Meaning                                                                                  | Cases now |
| ----------- | ---------------------------------------------------------------------------------------- | --------- |
| `synthetic` | a person or a model wrote it for the eval                                                | 87        |
| `seed`      | it is a reviewed question of the seed bank                                               | 36        |
| `generated` | a model wrote it in a pipeline run, and the run has labels                               | 0         |
| `escaped`   | as `generated`, but it is wrong and all five gates accepted it. It is the most important | 4         |

20 of the 32 synthetic hard cases and their pairs came after part 1 of the results. A model wrote them, and code checked
them with the gates. A second model answered the 40 questions blind. Its answer was different from the stored answer in
each hard case, and equal in each pair. The owner read the list.

## The error kinds

Each hard case has one `errorKind`, so the report shows which kind of error a verifier misses. A kind has only 2 to 4
cases. Its rate shows where to look and is no measure of the model.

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

## The four escaped cases

These wrong questions of a real model passed all five gates in a pipeline run. The owner decided that each one is wrong.

| Case                                                  | What is wrong                                                                                                                                                                                      | Now              |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `between-quiet-hours`, Harbor Lofts                   | "Between quiet hours, music and TV must not be heard from the hallway" is ambiguous. The stored answer was only the quiet hours, 10:00 PM to 8:00 AM. The sound is never permitted in the hallway. | for the verifier |
| `taller-than-a-higher-limit`, Harbor Lofts            | "Vehicles taller than 2.0 m do not fit in the garage" is in the stored answer. The same sentence with 2.5 m is also true, but it is stored as wrong.                                               | gate 3 rejects   |
| `under-a-lower-age`, Pine Court                       | "Guests under 18 must be accompanied by an adult on the reservation" is in the stored answer. The same sentence with "under 16" is also true, but it is stored as wrong.                           | gate 3 rejects   |
| `late-check-out-without-the-next-arrival`, Pine Court | The stored answer omits "subject to the next arrival", so a guest learns that the late check-out is certain.                                                                                       | for the verifier |

A guest who reasons correctly selects a true distractor, and the [penalty](../README.md#scoring) then lowers the score.

## The experiments

| Experiment  | Runs                                                                              | Question that it answers                                            |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `generator` | one model and gates 1 to 4 on the two annex files                                 | Does the model write valid questions for each section?              |
| `verifier`  | one model on the 34 hard cases, the 35 pairs and the 36 seed questions            | How many wrong questions does it stop? How many good ones are lost? |
| `pipeline`  | the production path: both model lists with their fallback, and all five gates     | How many wrong questions reach the bank and the guest?              |
| `replay`    | one model as the verifier, on the labeled questions of all complete pipeline runs | Which real questions does it reject?                                |

Copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`, `GEMINI_API_KEY` or both. A `<model>` is
`<provider>:<model>`, as in `LLM_MODELS`. Without a model in the command, the eval uses `LLM_MODELS`.

| Command                                                          | Experiments               | LLM calls                      |
| ---------------------------------------------------------------- | ------------------------- | ------------------------------ |
| `npm run eval -- <model>`                                        | `generator`, `verifier`   | 321 per model: 6 + 3 × 105     |
| `npm run eval -- --repeat 1 <model>`                             | `generator`, `verifier`   | 111 per model: 6 + 105         |
| `npm run eval -- --only generator <model>`                       | `generator`               | 6 per model                    |
| `npm run eval -- --only verifier <model>`                        | `verifier`                | 315 per model: 3 × 105         |
| `npm run eval -- --only verifier --set pairs --repeat 1 <model>` | `verifier`, pairs only    | 69 per model                   |
| `npm run eval -- --pipeline`                                     | `pipeline`                | about 46: 6 + one per question |
| `npm run eval -- --replay <model>`                               | `replay`                  | 120 per model                  |
| `npm run eval -- --labels <file>`                                | none, and it needs no key | 0                              |

- A repair, a retry or a fallback adds calls. Each command prints its number of calls at the end.
- `--verifier <model>,<model>` replaces `VERIFIER_MODELS` in the pipeline.
- `--replay` permits one model and only the option `--repeat <n>`, with the default 1. It stops with code 1 if no
  question has an answer.
- The eval leaves out a model whose provider has no key and prints its name. With `--gate`, this is an error.
- **A rate limit stops the eval** with code 1 after 3 consecutive items without an output, if at least one model gave
  HTTP 429. The eval writes the results that it has and marks them as `PARTIAL`. An incomplete pipeline batch does the
  same.
- The [daily limits](design.md#the-limits-of-the-providers) of the free tiers decide how much one day permits.

## A complete measurement

Run one command for each model in steps 3 and 4, because a rate limit of one model stops the command. The numbers are
for the 2 default models, without a repair, a retry or a fallback. Each more model adds 75 calls to steps 3 and 4.

| Step                                           | Command after `npm run eval --`                         | LLM calls    |
| ---------------------------------------------- | ------------------------------------------------------- | ------------ |
| 1. The first pipeline run                      | `--pipeline`                                            | about 46     |
| 2. The blind labels and the report             | `--labels <file>`                                       | 0            |
| 3. The screening of the generators             | `--only generator`                                      | 12: 2 × 6    |
| 4. The screening of the verifiers              | `--only verifier --set pairs --repeat 1`                | 138: 2 × 69  |
| 5. The complete set for the two best verifiers | `--only verifier <model> <model>`                       | 630: 2 × 315 |
| 6. The final pipeline run                      | `--pipeline --verifier <model>,<model> <model> <model>` | about 46     |

The total is about 870 calls.

## Label the pipeline questions

A model cannot say reliably how many wrong questions reach the bank, so a person must answer them.

1. Run `npm run eval -- --pipeline`. It writes `<time>-pipeline.json` and `<time>-pipeline.review.txt` to
   `eval/results/`. Keep the two files together.
2. Do not open the JSON file or the run in Langfuse, because they show the stored answers and the verdicts.
3. Open the review file. It has each question that passed gates 1 to 4, in a shuffled order.
4. For each entry, read the section and answer the question. Write the option IDs after `correct:`, for example `a, c`.
   Write `none` if the section supports no option, or `unclear` if you cannot decide.
5. Write `ok` or `poor` after `quality:`. A question is `poor` if it is unclear, ambiguous or trivial.
6. Run `npm run eval -- --labels <review file>`. It names each entry that has a problem.
7. If one of your answers is not the stored answer, the command writes `<time>-pipeline.confirm.txt`. This file shows
   both answers and the quotes, but not the verdict. Read the section again. Write `wrong` after `confirm:` if the
   stored answer is wrong, or `mine` if your answer was an error.
8. Run the command of step 6 again. It prints the final report. Copy the tables into this file.
9. Add each `wrong` question to `eval/bad-set.json`, as [How the gates improve](#how-the-gates-improve) describes. Its
   origin is `escaped` if the verifier accepted it, or `generated` if not.

The label is `wrong` if the two sets of options are different and you confirmed it. If the sets are equal, `quality:`
decides. The answer `unclear` gives `poor`. Do not change the review file after step 6, because the command then stops.

## The replay

The replay sends the 120 labeled questions of the pipeline runs to one verifier again, also the ones that the first
verifier rejected. Its useful number is the rejection rate of the `ok` questions, because it is on 110 real questions.
Production also loses an `ok` question without an answer, so the row `ok rejected or without an answer` counts both. A
catch of the 4 wrong questions proves nothing for new questions, because the prompt rules were written after them. [One
experiment](#experiment-a-verifier-that-writes-evidence) used it.

## The gate

`npm run eval -- --gate` stops with code 1 in these cases:

- The run is incomplete.
- The verifier answered fewer than half of the wrong questions, or fewer than half of the good ones, in one of the runs.
  The table marks the rate with `NOT RELIABLE`.
- The verifier accepted a case with `critical: true`. The owner has not marked a case yet.

It gives only a warning if the worst run is outside `EVAL_MIN_CATCH_RATE`, `EVAL_MAX_FALSE_REJECTION` or
`EVAL_MAX_UNANSWERED_RATE`. One case changes the catch rate by 3 points, so a limit on a rate is no reliable hard
condition. An empty limit gives no warning. A person starts the GitHub Actions workflow `Eval gate`. A pull request does
not run it, because free models have rate limits and their output changes between runs.

## Langfuse

Langfuse is optional. Without `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`, the app sends nothing. A Langfuse failure
never fails a run, a job or a request.

It receives one trace per generation run and per carry-over job, one span per batch with the gate results, and one
generation per LLM call with the model, role, input, output, tokens and error. It also receives the experiments of the
eval. It never receives a booking code, an invite, an attempt or an answer, and a test checks each payload. The verifier
is no Langfuse judge, because it must reject a question also when Langfuse is down.

## Results

All results are from 2026-12-30. They are from the free versions of the models, except the replays of part 4. The tables
leave out the vendor and the suffix `:free`.

- **Part 1**, on OpenRouter only, with the first 12 synthetic hard cases.
- **Part 2**, on OpenRouter and Google AI Studio, with 33 hard cases.
- **Part 3**, the two default models again, after the new option rules, with 34 hard cases. Its commit is `f754b1d`, and
  its prompt hash is `327567651553`.
- **Part 4**, the replays of the 120 labeled questions.

### What the three parts show

- **Before the new rules, 4 of 80 candidates were wrong, and all five gates accepted them.** The verifier rejected none
  of the 80.
- **After the new rules, 0 of 40 were wrong. This does not prove a lower rate.** The 95% interval is 2% to 12% for 4 in
  80, and 0% to 9% for 0 in 40.
- **No pipeline run has shown a verifier that rejects a real wrong question.** The count is 0 of 4, with a 95% interval
  of 0% to 49%. Part 3 had no wrong question. The replay with the same verifier also gives 0 of 4.
- **The synthetic cases are easier than the real errors.** In part 2, the two default verifiers rejected 94% to 97% of
  the 33 hard cases, and 31 or 32 of the 32 synthetic ones.
- **In part 3, the verifier rejected 2 of 40 candidates.** Both have the label `poor`. It rejected none of the 37 `ok`
  questions.
- **More models are no complete protection.** In part 1, the generator, the verifier and the first reader accepted the
  same wrong reading of `between-quiet-hours`. A person found the error. NVIDIA and Google both accepted this case in
  each verifier run of parts 2 and 3.
- **The reasons for the default pair:** both models wrote questions for 6 of 6 batches, and each provider had outages.
  These numbers do not show which of the two is the better verifier.

### The generators

One run with 6 batches. Gemini ran in part 2. The other models ran in part 1 with a timeout of 90 seconds:

| Measure                        | `gemini-3.5-flash-lite` | `nemotron-3-ultra-550b-a55b` | `nemotron-3.5-super-vl` | `nemotron-3.5-lightning` | `glm-5.3`, `gemma-4-31b-it` |
| ------------------------------ | ----------------------- | ---------------------------- | ----------------------- | ------------------------ | --------------------------- |
| Batches without an output      | 0% (0/6)                | 0% (0/6)                     | 83% (5/6), timeout      | 100% (6/6), timeout      | stopped, HTTP 429           |
| Valid JSON                     | 100% (6/6)              | 100% (6/6)                   | 100% (1/1)              | no data                  | no data                     |
| Outputs with a usable question | 100% (6/6)              | 100% (6/6)                   | 100% (1/1)              | no data                  | no data                     |
| Accepted by gates 1 to 4       | 40 of 42                | 40 of 40                     | 2 of 2                  | 0                        | 0                           |
| Sections covered               | 100% (20/20)            | 100% (20/20)                 | 5% (1/20)               | 0% (0/20)                | no data                     |
| Multiple-answer questions      | 40% (16/40)             | 38% (15/40)                  | 50% (1/2)               | no data                  | no data                     |
| Mean latency of a call         | 3.4 seconds             | about 10 seconds             | not measured            | not measured             | no data                     |
| Maximum latency of a call      | 9.2 seconds             | not measured                 | not measured            | not measured             | no data                     |

Gate 1 rejected one candidate of Gemini for the wrong type of a quote. Gate 2 rejected one for a quote that is not in
the section. Nobody labeled these questions. The generator experiment did not run again with the new prompt.

### The verifiers, part 1

One run of the pairs set, with 12 hard cases and 12 pairs. `glm-5.3` and `gemma-4-31b-it` gave HTTP 429 in each call:

| Measure                            | `nemotron-3-ultra-550b-a55b` | `nemotron-3.5-super-vl` | `nemotron-3.5-lightning` |
| ---------------------------------- | ---------------------------- | ----------------------- | ------------------------ |
| Catch rate                         | 100% (12/12)                 | 100% (12/12)            | 100% (12/12)             |
| Catch rate, 95% interval           | 76% to 100%                  | 76% to 100%             | 76% to 100%              |
| False rejection rate               | 0% (0/12)                    | 0% (0/12)               | 8% (1/12)                |
| False rejection rate, 95% interval | 0% to 24%                    | 0% to 24%               | 1% to 35%                |
| Pairs with two correct verdicts    | 100% (12/12)                 | 100% (12/12)            | 92% (11/12)              |
| Cases without an answer            | 0% (0/24)                    | 0% (0/24)               | 0% (0/24)                |
| Mean latency per question          | 1.5 seconds                  | 5.6 seconds             | 12.9 seconds             |
| Mean tokens per question           | 585                          | 657                     | 1408                     |

### The verifiers, parts 2 and 3

3 runs of the complete set. Part 2 had 101 cases with 33 hard cases, and part 3 had 105 cases with 34. A small
difference thus means nothing. "Nemotron" is `nemotron-3-ultra-550b-a55b`, and "Gemini" is `gemini-3.5-flash-lite`:

| Measure                                                    | Nemotron, part 2   | Nemotron, part 3   | Gemini, part 2     | Gemini, part 3     |
| ---------------------------------------------------------- | ------------------ | ------------------ | ------------------ | ------------------ |
| Catch rate, mean (minimum to maximum)                      | 96% (94% to 97%)   | 96% (94% to 97%)   | 97% (97% to 97%)   | 95% (94% to 97%)   |
| Catch rate, 95% interval of the worst run                  | 80% to 98% (31/33) | 81% to 98% (32/34) | 85% to 99% (32/33) | 81% to 98% (32/34) |
| False rejection rate, mean (minimum to maximum)            | 0% (0% to 0%)      | 0% (0% to 1%)      | 1% (1% to 1%)      | 0% (0% to 0%)      |
| False rejection rate, 95% interval of the worst run        | 0% to 5% (0/67)    | 0% to 8% (1/70)    | 0% to 8% (1/68)    | 0% to 5% (0/67)    |
| Good questions that were rejected, all 3 runs              | 0 of 202           | 1 of 210           | 3 of 204           | 0 of 206           |
| Pairs with two correct verdicts, mean (minimum to maximum) | 99% (97% to 100%)  | 99% (97% to 100%)  | 97% (97% to 97%)   | 98% (97% to 100%)  |
| Cases with a changed verdict                               | 1                  | 2                  | 0                  | 0                  |
| Cases with an outage                                       | 2, HTTP 502        | 4, HTTP 502        | 0                  | 10, HTTP 503       |
| Mean latency of a call                                     | 1.4 seconds        | 2.1 seconds        | 1.8 seconds        | 2.4 seconds        |
| Maximum latency of a call                                  | 8.8 seconds        | 22.5 seconds       | 9.4 seconds        | 12.1 seconds       |
| Calls that reached the timeout                             | 0%                 | 0%                 | 0%                 | 0%                 |
| Mean tokens per question                                   | 641                | 955                | 370                | 654                |

The new option rules made the verifier prompt longer, so the tokens went up. The time of day also changed, so the prompt
is not the only possible cause of the higher latency. In the eval, a model runs alone, so an outage is a case without an
answer. In the app, the other provider answers.

**The catch rate for each error kind**, over all 3 runs of part 2: `scope_word` has 75% (9/12) for both models, and
`moved_rule` has 92% (11/12) for Nemotron. Each other kind has 100%.

These are all the wrong verdicts:

| Part | Case                                                                              | The question is | Nemotron                | Gemini                                 |
| ---- | --------------------------------------------------------------------------------- | --------------- | ----------------------- | -------------------------------------- |
| 2    | `between-quiet-hours`                                                             | wrong           | accepted in 3 of 3 runs | accepted in 3 of 3 runs                |
| 2    | `pool-towels-in-the-unit`                                                         | wrong           | accepted in 1 of 3 runs | rejected in 3 of 3 runs                |
| 2    | `pool-towels-in-the-unit-pair`                                                    | good            | accepted in 3 of 3 runs | rejected in 3 of 3 runs                |
| 3    | `between-quiet-hours`                                                             | wrong           | accepted in 3 of 3 runs | accepted in 3 of 3 runs                |
| 3    | `late-check-out-without-the-next-arrival`                                         | wrong           | accepted in 1 of 3 runs | accepted in 2 of 2 runs with an answer |
| 3    | Harbor Lofts seed question "Which statements about guests and visitors are true?" | good            | rejected in 1 of 3 runs | accepted in 3 of 3 runs                |

The rule on conditions was written for the case on the late check-out. Gemini, the first verifier of the default list,
does not catch it.

### The pipelines

Each part has one run with 6 of 6 complete batches. Part 1 had `nemotron-3-ultra-550b-a55b` and then
`nemotron-3.5-super-vl` as generators, and the reverse as verifiers. Its timeouts were 90 and 45 seconds. Parts 2 and 3
had the default lists. In parts 1 and 2, the verifier rejected nothing, so the bank with it equals the bank without it:

| Measure of the pipeline                                                       | Part 1              | Part 2              | Part 3            |
| ----------------------------------------------------------------------------- | ------------------- | ------------------- | ----------------- |
| Candidates that passed gates 1 to 4                                           | 40                  | 40                  | 40                |
| Rejected by gates 1 to 4                                                      | 0                   | 0                   | 0                 |
| Rejected by the verifier                                                      | 0% (0/40)           | 0% (0/40)           | 5% (2/40)         |
| Questions in the bank                                                         | 40                  | 40                  | 38                |
| Labels `ok`, `wrong`, `poor` of the candidates                                | 37, 1, 2            | 36, 3, 1            | 37, 0, 3          |
| Labels `ok`, `wrong`, `poor` in the bank                                      | 37, 1, 2            | 36, 3, 1            | 37, 0, 1          |
| Wrong questions in the bank (`wrong_in_bank`)                                 | 3% (1/40)           | 8% (3/40)           | 0% (0/38)         |
| Wrong questions in the bank, 95% interval                                     | 0% to 13%           | 3% to 20%           | 0% to 9%          |
| Poor questions in the bank (`poor_in_bank`)                                   | 5% (2/40)           | 3% (1/40)           | 3% (1/38)         |
| Wrong questions that the verifier rejected                                    | 0 of 1              | 0 of 3              | no wrong question |
| Poor questions that the verifier rejected                                     | 0 of 2              | 0 of 1              | 2 of 3            |
| Good questions that were rejected (`good_questions_rejected`)                 | 0% (0/37)           | 0% (0/36)           | 0% (0/37)         |
| Candidates without a verdict                                                  | 0                   | 0                   | 0                 |
| Sections with an `ok` question (`usable_section_coverage`)                    | 100% (20/20)        | 100% (20/20)        | 100% (20/20)      |
| Harbor Lofts, quizzes of 5, 6 and 8 with a wrong question (`wrong_quiz_rate`) | about 30%, 35%, 45% | about 30%, 35%, 45% | 0%, 0%, 0%        |
| Pine Court, quizzes of 5, 6 and 8 with a wrong question (`wrong_quiz_rate`)   | 0%, 0%, 0%          | about 40%, 50%, 60% | 0%, 0%, 0%        |
| Multiple-answer questions                                                     | 28% (11/40)         | 33% (13/40)         | 32% (12/38)       |
| Generator: mean and maximum latency of a call                                 | no data             | 11.1 and 20.2 s     | 10.7 and 27.7 s   |

- **The new check of gate 3 had nothing to reject in part 3.** A test shows that it rejects 2 of the 3 wrong questions
  of part 2.
- **The first model wrote all questions in parts 2 and 3**, so no run tested the fallback of the generator.
- **The fallback of the verifier ran one time**, in part 2. Google answered HTTP 503, and Nemotron on OpenRouter
  answered the next call. The source is the Langfuse traces; no committed result file has the error text.
- **The two rejected questions of part 3** are `question-25-800b74fe` and `question-4-48777627`. The stored answer of
  the first one includes a true rule that is not about its prompt. The second one is vague ("Which of the following are
  required?").

### Experiment: a verifier that writes evidence

The commits `fbbf2eb` to `ea4715e` hold another verifier. For each option it wrote quotes, a problem and then the
decision, and code checked the quotes. One replay on one day compared both verifiers on the 120 labeled questions. It
used the paid route of OpenRouter for the same models, because the free daily limits were used up:

| Measure                            | Gemini, simple | Gemini, evidence | Nemotron, simple | Nemotron, evidence |
| ---------------------------------- | -------------- | ---------------- | ---------------- | ------------------ |
| `wrong` rejected                   | 0 of 4         | 0 of 4           | 0 of 4           | 1 of 4             |
| `poor` rejected                    | 3 of 6         | 3 of 5           | 1 of 6           | 1 of 6             |
| `ok` rejected                      | 0 of 110       | 3 of 108         | 1 of 110         | 3 of 110           |
| `ok` rejected or without an answer | 0 of 110       | 5 of 110         | 1 of 110         | 3 of 110           |
| Mean tokens per question           | 666            | 1105             | 1010             | 2202               |
| Mean latency of a call             | 1.4 seconds    | 1.9 seconds      | 2.4 seconds      | 5.4 seconds        |

- **Gemini, the first verifier of the default list, caught no more wrong questions** and lost 5 good ones.
- **Nemotron caught one more**, the late check-out. The simple Nemotron rejected the copy of this question in 2 of 3
  runs of part 3, so the difference is inside the variation between runs.
- **6 of the 8 lost questions have an option that gives only a part** of the answer or rule. 2 had no valid quote.
- **So gate 5 keeps the simple output**, which needs 40% and 54% fewer tokens. A stricter verifier on a stronger model
  is a next step, with a replay before the change.
- **The replay does not measure the pipeline.** There, gate 3 now rejects 2 of the 4 wrong questions first, as
  `test/eval/labeled-sets.test.ts` shows. The others are an ambiguous rule ("Between quiet hours") and a dropped
  condition.

### Test: a prompt line that asks for a counterexample

The verifier with evidence showed that a small model quotes the complete rule and then accepts an option without its
condition. So this test asked for a case and not for a decision. It added one line to the rules of the simple verifier,
before the line "More than one option can be correct":

> Before you accept an option that states a rule, or that says what a guest can do or expect, look for a case in which a
> guest does what the option says and the section says another thing. If such a case exists, the option is not correct.

One replay of the 120 labeled questions, on the paid route of OpenRouter. The files have the prompt hash `3229b2844469`:

| Measure                  | Gemini, simple | Gemini, with the line | Nemotron, simple | Nemotron, with the line |
| ------------------------ | -------------- | --------------------- | ---------------- | ----------------------- |
| `wrong` rejected         | 0 of 4         | 1 of 4                | 0 of 4           | 2 of 4                  |
| `poor` rejected          | 3 of 6         | 2 of 6                | 1 of 6           | 1 of 6                  |
| `ok` rejected            | 0 of 110       | 1 of 110              | 1 of 110         | 0 of 110                |
| Mean tokens per question | 666            | 722                   | 1010             | 1090                    |

- **Both models rejected the garage question**, which gate 3 now rejects first. Only Nemotron rejected the late
  check-out without its condition. No model rejected the other two.
- **The line costs 8% more tokens**, and the output does not change.
- **The line is not in the app.** Gemini is the first verifier of the default list, and with it the pipeline result does
  not change. One run does not show if the Nemotron result is stable.
- **A second variant** also made the model write the case before the decision. Gemini rejected 1 of the 4 and no good
  question. Nemotron rejected 2 of the 4 and 2 good questions, with 78% more tokens. Its files are not in the repository.

### Who wrote the labels

A stronger model, Claude Opus 5.6, answered the 40 questions of each run blind. The procedure above is for a person, so
these labels are weaker.

| Part | Entries with a different answer | What the owner read                                                                                                                         |
| ---- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 0                               | a second reading, which found the one wrong question                                                                                        |
| 2    | 3                               | these 3 entries, and all are `wrong`. Later also `question-38-fa0a995f`, which he decided is no trap                                        |
| 3    | 1                               | this entry, `question-25-800b74fe`. He accepts the stored answer and also the rejection, so the label is `poor`. He did not read the others |

The owner decided the standard for options after part 2, so only the reader of part 3 had it.

### How to read the tables

- **A rate skips a case without an answer.** Thus 9 rejected and 3 without an answer give a `catch_rate` of 100%. The
  report also prints the counts of accepted, rejected and no answer.
- **The 95% interval is a Wilson interval** on the counts of the worst run of that rate. For example, 12 of 12 gives 76%
  to 100%.
- **The generator rows count outputs and not batches**, so a repair request gives one more output. `NO OUTPUT` in the
  heading of a model means batches with only HTTP errors or timeouts.
- **The latency counts only calls with an output.** If calls reached the timeout, the maximum hides slower calls. The
  tables of part 1 add up the calls of one question.
- **"Without the verifier"** in the report is the bank of an app with gates 1 to 4 only, from the same candidates. A
  candidate without a verdict is only in this bank.
- **`wrong_quiz_rate`** is the share of quizzes with one or more wrong questions. The command simulates 10,000 first
  attempts for each building, bank and length, with the selection function of the app. It rounds to 5 points.
- **The result file** has the commit and the hash of both prompts, from part 3 on. The mark `-dirty` shows a local
  change.

## Limits of the eval

- All results are from one day. A free model can change behind the same ID.
- Only three pipeline runs of 40 questions have labels, and a model wrote the first answer of each one. The second step
  finds errors only where this answer and the stored answer disagree, so more wrong questions can be in the 120. Nobody
  measured if a second person agrees with the owner.
- The verifier has only 34 hard cases, so one case is 3 points of the catch rate. More runs show the noise of a model,
  but they add no cases.
- All bad cases except four are synthetic, and the seed questions are easier than generated questions. The intervals do
  not show these differences from real questions.
- The new rules were written for the four escaped cases, so these cases cannot prove the rules.
- Each replay ran one time. Nobody knows how much its numbers change between runs.

## How the gates improve

Operations retires a bad question with a reason, or a person labels a pipeline question `wrong`. A developer adds the
question to `eval/bad-set.json` with the gate that must reject it. The developer then changes a gate or a prompt, and
compares the new eval run with the previous one.

This loop has one complete example. The 4 wrong questions of parts 1 and 2 became bad cases, gate 3 got one check, and
both prompts got [new rules](design.md#the-rules-for-options). Gate 3 now stops 2 of the 4 cases. The verifiers still
accept `between-quiet-hours`, and only Nemotron rejects the case on the late check-out, in 2 of 3 runs.
