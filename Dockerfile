FROM docker.io/library/node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM docker.io/library/node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    VELLUM_HOST=0.0.0.0 \
    VELLUM_AI_PORT=8787 \
    VELLUM_VAULT=/data/vault
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY server ./server
EXPOSE 8787
CMD ["node_modules/.bin/tsx", "server/ai.mjs"]
