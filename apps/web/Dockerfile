# Build context: repository root.
FROM node:24-alpine AS build
RUN npm install -g pnpm@11.2.2
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@tandem/web..."
RUN pnpm --filter @tandem/web build

FROM node:24-alpine
# git reads repos for the code browser (read-only volume).
RUN apk add --no-cache git
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
