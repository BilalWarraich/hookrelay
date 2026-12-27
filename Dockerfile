# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Demo receiver used by docker compose (not part of the service).
FROM deps AS receiver
COPY tsconfig.json ./
COPY src ./src
COPY examples ./examples
USER node
CMD ["npx", "tsx", "examples/receiver.ts"]

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
USER node
EXPOSE 3000 9464
# Same image for both roles; compose overrides the command for the worker.
CMD ["node", "dist/main-api.js"]
