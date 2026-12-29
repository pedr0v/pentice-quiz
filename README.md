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

## Live eval

`npm run eval` measures each model of `LLM_MODELS` on the labeled sets in `eval/`.
It needs `OPENROUTER_API_KEY`. To measure one model, run `npm run eval -- <model>`.

One model needs 54 requests, or more if the app repairs an output.
OpenRouter permits 50 requests per day on free models, or 1000 after a credit purchase of $10.

## Runtime notes

- Node runs the TypeScript files directly. There is no build step for the server.
- The Node 26 documentation gives `node:sqlite` the stability level "1.2 - Release candidate".
- Node 26.11 renames `DatabaseSync` to `Database` and keeps the old name as an alias. The app uses
  the old name, because it also works on earlier Node 26 versions.
