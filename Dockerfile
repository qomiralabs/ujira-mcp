# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Qomira Labs
#
# The UJIRA server, Stellar testnet only. One image runs the roles named in
# UJIRA_ROLES: web, worker, or both when unset. Keys and the mandate come
# from the environment at run time; nothing secret is baked in.
#
# Every stage starts from the same Node image, pinned by digest so a moved
# tag cannot change what is built or shipped. The digest is the multi
# platform index for the tag beside it. To move to a newer Node, change all
# four FROM lines together; test/dockerfile.test.ts fails while they differ.

# The console web app, built on its own so its dependencies never reach the
# server image; only the static files in console/dist are copied over.
FROM node:22.23.5-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS console
WORKDIR /console
COPY console/package.json console/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY console/ ./
# The console screens that read /v1 instead of /api once someone is signed in,
# such as "payouts,receipts" or "all". All of them by default: with sign in
# on, the old /api serves a console mandate in full only to its owner.
ARG VITE_V1_SCREENS=all
RUN npm run build

# The embed widget, the same way: only embed/dist is copied over, the main
# ujira-embed.js and the Albedo chunk it loads on demand. Its build fails
# when the files are over their size budget.
FROM node:22.23.5-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS embed
WORKDIR /embed
COPY embed/package.json embed/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY embed/ ./
RUN npm run build

FROM node:22.23.5-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22.23.5-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
# This image is the testnet server behind ujira.co, which runs the demo (the
# faucet, the public /mcp and the SDP rail). A host that wants the product
# alone sets UJIRA_DEMO_FEATURES=off; a mainnet image must not set it at all.
# Railway terminates TLS at its edge, which replaces any X-Real-IP a caller
# sends with the address that reached it, so that one header is read and
# nothing else. With no header pinned, X-Forwarded-For would be tried next, and
# a caller could then choose their own rate limit bucket whenever X-Real-IP
# went missing. Behind another proxy, set UJIRA_CLIENT_IP_HEADER to the header
# it overwrites; facing the internet directly, set UJIRA_TRUST_PROXY=0.
# UJIRA_RECEIPTS_FILE is where the file store, the default, keeps its files,
# and it needs a volume at /data. With UJIRA_STORE=postgres, as ujira.co runs,
# nothing reads or writes /data and the container needs no volume, which lets
# a host start the new release before it stops the old one.
ENV NODE_ENV=production \
    PORT=8080 \
    UJIRA_NETWORK=testnet \
    UJIRA_DEMO_FEATURES=on \
    UJIRA_TRUST_PROXY=1 \
    UJIRA_CLIENT_IP_HEADER=X-Real-IP \
    UJIRA_RECEIPTS_FILE=/data/receipts.json \
    UJIRA_CONSOLE_DIR=/app/console/dist \
    UJIRA_EMBED_DIR=/app/embed/dist
WORKDIR /app
COPY package.json package-lock.json LICENSE ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force
COPY --from=build /app/dist ./dist
# The entrypoint runs the pending migrations before the server starts, when
# UJIRA_DB_MIGRATOR_URL is set, and starts the server without that login;
# dist/db/migrate.js reads them from here.
COPY db/migrations ./db/migrations
COPY --from=console /console/dist ./console/dist
COPY --from=embed /embed/dist ./embed/dist
COPY site ./site
COPY docker/entrypoint.sh /usr/local/bin/ujira-entrypoint
# setpriv is how the entrypoint drops to the node user; fail the build if the
# base image ever stops shipping it rather than run the server as root. /data
# is owned by node so that a new volume mounted there for the file store
# starts out writable by the server.
RUN chmod 0755 /usr/local/bin/ujira-entrypoint \
    && command -v setpriv \
    && mkdir -p /data \
    && chown node:node /data
EXPOSE 8080
# The worker role alone has no port to ask, so its container counts as healthy
# while the process runs; every role that serves HTTP must answer /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "if((process.env.UJIRA_ROLES||'').trim()==='worker')process.exit(0);fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/ujira-entrypoint"]
CMD ["node", "dist/server/main.js"]
