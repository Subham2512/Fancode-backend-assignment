# Debian-based, so better-sqlite3's ready-built glibc binary can be used
FROM node:24-bookworm-slim

WORKDIR /app

# Dependencies first: Docker reuses this layer while these files are unchanged.
# .npmrc must be here so that npm ci does not try to compile SQLite.
COPY package.json package-lock.json .npmrc ./
RUN npm ci

# Tests and mocks are included, so one image can run and verify everything
COPY tsconfig.json ./
COPY src ./src
COPY mocks ./mocks
COPY tests ./tests

# The app runs as a non-root user. It may write only to the database folder
# and the test runner's cache folder.
RUN mkdir /data node_modules/.vitest-cache \
    && chown node:node /data node_modules/.vitest-cache

# HOST is 0.0.0.0 so that connections from outside the container can reach the app
ENV HOST=0.0.0.0 \
    DB_PATH=/data/matches.db

USER node

EXPOSE 3000

# Start node directly, so it receives Docker's stop signal and can shut down cleanly
CMD ["node", "--import", "tsx", "src/server.ts"]