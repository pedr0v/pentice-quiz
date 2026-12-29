# The build stage has the development packages. The final image does not.
FROM node:26-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# The pages import some types and functions from src/.
COPY src ./src
COPY web ./web
RUN npm run build

FROM node:26-slim AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-slim
ENV NODE_ENV=production DATABASE_PATH=/data/quiz.db
WORKDIR /app
COPY --from=packages /app/node_modules ./node_modules
COPY --from=web /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY seed ./seed
COPY src ./src
# A new Docker volume copies the owner of this folder.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
# Node must be process 1. npm does not send the stop signal to the app.
CMD ["node", "src/main.ts"]
