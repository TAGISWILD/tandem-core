# Verification sandbox image (Phase 7): what candidate merges are checked in.
# Runs with no network, a read-only root and a tmpfs /tmp (see
# services/orchestrator/src/sandbox.rs), so the toolchain is baked in.
FROM node:24-alpine
RUN npm install -g typescript@5.9.3 pnpm@11.2.2 && npm cache clean --force
USER node
WORKDIR /tmp
