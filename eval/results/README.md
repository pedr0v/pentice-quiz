# Results of the live eval

These files are the evidence of the first run with real models, on 2026-12-30 (UTC). The commands start with
`npm run eval --`. The upstream limit is HTTP 429 from the provider of a free model.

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
