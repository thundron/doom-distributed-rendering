# Multi-architecture Node 22 LTS image; Debian package resolution is also frozen.
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS base
ARG DEBIAN_SNAPSHOT=20260525T000000Z
RUN rm /etc/apt/sources.list.d/debian.sources \
 && printf '%s\n' \
    "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}/ bookworm main" \
    "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}/ bookworm-security main" \
    > /etc/apt/sources.list
WORKDIR /app

FROM base AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl g++ gcc libc6-dev make patch python3 unzip \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY engine/ engine/
RUN bash engine/build.sh

FROM base AS runtime
RUN apt-get update \
 && apt-get install -y --no-install-recommends iproute2 iputils-ping \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules/ node_modules/
COPY --from=build /app/build/doom-worker /app/build/freedoom1.wad build/
COPY --from=build /app/build/*-LICENSE.txt /app/build/Freedoom-*.txt licenses/
COPY package.json ./
COPY transport/ transport/
COPY session/ session/
COPY fleet/ fleet/
COPY shared/ shared/
COPY swarm/ swarm/
COPY client/ client/
COPY app/ app/
COPY lab/ lab/
ENV DOOM_ENGINE=/app/build/doom-worker DOOM_WAD=/app/build/freedoom1.wad
CMD ["node", "session/bench.mjs"]
