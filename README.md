# Pentice pre-arrival quiz

The app builds a quiz from the house rules of a building. A guest answers the quiz before arrival.
The app scores each answer and shows the front desk which rules guests misunderstand.

This README is a placeholder. The full version comes with the last build step.

## Run

1. Install Node 26 or later.
2. Run `npm install`.
3. Copy `.env.example` to `.env` and set the values.
4. Run `npm start`.

## Checks

```sh
npm run lint && npm run typecheck && npm test
```

## Runtime notes

- Node runs the TypeScript files directly. There is no build step for the server.
- The Node 26 documentation gives `node:sqlite` the stability level "1.2 - Release candidate".
