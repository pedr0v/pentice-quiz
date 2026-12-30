# Results of the live eval

These files are the evidence of the first runs with real models, on 2026-12-30 (UTC). The commands start with
`npm run eval --`. The upstream limit is HTTP 429 from the provider of a free model.

The runs have two parts. The time is in the name of each file:

- **Part 1**, 00:20 to 00:56. All models ran on OpenRouter.
- **Part 2**, 03:17 to 03:42. The models ran on OpenRouter and on Google AI Studio, with the code of commit `f7fafc1`.
  Each command with a Google model had `LLM_MIN_INTERVAL_MS=4500`. This was a precaution, because nobody knew the
  limit of the free tier before the run. The command with only an OpenRouter model used 3500, the only default at that
  commit.

# Part 1

## Pipeline

| File | Command | Outcome |
|---|---|---|
| `2026-12-30T00-20-34-pipeline.json` and `.review.txt` | `--pipeline google/gemma-4-31b-it:free google/gemma-4-26b-a4b-it:free nvidia/nemotron-3.5-super-vl:free` | stopped by the upstream limit of the two Gemma models. The third model reached the timeout of 20 seconds. No question |
| `2026-12-30T00-23-17-pipeline.json` | `--pipeline nvidia/nemotron-3-ultra-550b-a55b:free nvidia/nemotron-3.5-super-vl:free` | complete, 40 questions. The timeouts were 90 and 45 seconds |
| `2026-12-30T00-23-17-pipeline.review.txt` and `.confirm.txt` | `--labels eval/results/2026-12-30T00-23-17-pipeline.review.txt` | complete: the labels of the 40 questions |

## Generators, `--only generator <model>`

| File | Model | Outcome |
|---|---|---|
| `2026-12-30T00-27-55-nvidia-nemotron-3-ultra-550b-a55b-free.json` | `nvidia/nemotron-3-ultra-550b-a55b:free` | complete |
| `2026-12-30T00-29-00-nvidia-nemotron-3.5-super-vl-free.json` | `nvidia/nemotron-3.5-super-vl:free` | complete, but 5 of 6 batches reached the timeout of 90 seconds |
| `2026-12-30T00-37-14-nvidia-nemotron-3.5-lightning-free.json` | `nvidia/nemotron-3.5-lightning:free` | complete, but 6 of 6 batches reached the timeout of 90 seconds |
| `2026-12-30T00-46-15-z-ai-glm-5.3-free.json` | `z-ai/glm-5.3:free` | stopped by the upstream limit after 3 of 6 batches |
| `2026-12-30T00-46-40-google-gemma-4-31b-it-free.json` | `google/gemma-4-31b-it:free` | stopped by the upstream limit after 3 of 6 batches |

## Verifiers, `--only verifier --set pairs --repeat 1 <model>`

| File | Model | Outcome |
|---|---|---|
| `2026-12-30T00-46-59-nvidia-nemotron-3-ultra-550b-a55b-free.json` | `nvidia/nemotron-3-ultra-550b-a55b:free` | complete, 24 cases |
| `2026-12-30T00-48-24-nvidia-nemotron-3.5-super-vl-free.json` | `nvidia/nemotron-3.5-super-vl:free` | complete, 24 cases |
| `2026-12-30T00-50-44-nvidia-nemotron-3.5-lightning-free.json` | `nvidia/nemotron-3.5-lightning:free` | complete, 24 cases |
| `2026-12-30T00-55-55-z-ai-glm-5.3-free.json` | `z-ai/glm-5.3:free` | stopped by the upstream limit after 3 of 24 cases |
| `2026-12-30T00-56-20-google-gemma-4-31b-it-free.json` | `google/gemma-4-31b-it:free` | stopped by the upstream limit after 3 of 24 cases |

# Part 2

## Generator, `--only generator <model>`

| File | Model | Outcome |
|---|---|---|
| `2026-12-30T03-17-47-google-gemini-3.5-flash-lite.json` | `google:gemini-3.5-flash-lite` | complete, 6 of 6 batches |

## Verifiers, the complete set, `--only verifier <model>`

| File | Model | Outcome |
|---|---|---|
| `2026-12-30T03-18-24-google-gemini-3.5-flash-lite.json` | `google:gemini-3.5-flash-lite` | complete, 3 runs of 101 cases. 304 calls for 303 verdicts, because one call got HTTP 429 and its retry had an output (note 1) |
| `2026-12-30T03-18-24-openrouter-nvidia-nemotron-3-ultra-550b-a55b-free.json` | `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free` | complete, 3 runs of 101 cases. 2 cases have no answer in one run, because the provider gave HTTP 502 |

## Final pipeline

The command of the pipeline run, in one line:

```
--pipeline --verifier google:gemini-3.5-flash-lite,openrouter:nvidia/nemotron-3-ultra-550b-a55b:free openrouter:nvidia/nemotron-3-ultra-550b-a55b:free google:gemini-3.5-flash-lite
```

| File | Command | Outcome |
|---|---|---|
| `2026-12-30T03-42-30-pipeline.json` | the command above | complete, 40 questions. 47 calls, because one verifier call to Google got HTTP 503 and the fallback on OpenRouter had an output (note 1) |
| `2026-12-30T03-42-30-pipeline.review.txt` and `.confirm.txt` | `--labels eval/results/2026-12-30T03-42-30-pipeline.review.txt` | complete: the labels of the 40 questions, and the second reading of 3 of them |

Note 1: the source is the Langfuse traces of the run; no committed result file has the error text. The HTTP 429 names a
limit of 15 for the free tier of `gemini-3.5-flash-lite`. The retry started 12.0 seconds after the error, so the client
used a delay from the provider. The trace does not show if the delay was in the header `Retry-After` or in the body.
