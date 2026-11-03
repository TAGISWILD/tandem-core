# Runs a TypeScript workspace package directly with Node's type stripping.
# Build context: repository root.
#   --build-arg PKG=@tandem/mcp --build-arg ENTRY=apps/mcp/src/server.ts
FROM node:24-alpine
RUN npm install -g pnpm@11.2.2
WORKDIR /repo
ARG PKG
ARG ENTRY
COPY . .
RUN pnpm install --frozen-lockfile --prod --filter "${PKG}..."
ENV NODE_ENV=production ENTRY=${ENTRY}
USER node
CMD ["sh", "-c", "exec node \"$ENTRY\""]
