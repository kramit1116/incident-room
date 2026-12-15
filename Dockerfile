# One image for both processes: the sync server (tsx) and the Next.js app (next start).
FROM node:22-slim
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY e2e/package.json ./e2e/package.json
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @incident-room/web build
RUN useradd --create-home --uid 10001 app && chown -R app /app
USER app
EXPOSE 3000 4000
