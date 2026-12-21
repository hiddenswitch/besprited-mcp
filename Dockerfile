FROM node:26-bookworm AS client
WORKDIR /app
COPY package.json yarn.lock .yarnrc.yml ./
RUN npm install -g corepack && corepack yarn install --immutable
COPY scripts scripts
COPY tsconfig.json ./
COPY src src
RUN npm run build && corepack yarn workspaces focus --production

FROM ubuntu:26.04
LABEL org.opencontainers.image.source="https://github.com/hiddenswitch/besprited-mcp" \
      org.opencontainers.image.description="Besprited MCP with local shared documents and browser editing"
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl libatomic1 python3-websockets libarchive13t64 libjpeg-turbo8 libgif7 libpng16-16t64 \
    libwebpmux3 libwebpdemux2 libfreetype6 libssl3t64 libsdl3-image0 libpixman-1-0 libtinyxml2-11 \
    && rm -rf /var/lib/apt/lists/*
COPY packaging/runtime.lock /opt/runtime.lock
ARG TARGETARCH
RUN set -eu; . /opt/runtime.lock; \
    case "$TARGETARCH" in amd64) digest=$SHA256 ;; arm64) digest=$SHA256_ARM64 ;; *) exit 1 ;; esac; \
    curl --retry 3 -fsSL "https://github.com/hiddenswitch/besprited-mcp/releases/download/runtime-${REVISION}/runtime-linux-${TARGETARCH}.tar.gz" -o /tmp/runtime.tar.gz; \
    echo "$digest  /tmp/runtime.tar.gz" | sha256sum -c -; \
    tar xzf /tmp/runtime.tar.gz -C /opt; rm /tmp/runtime.tar.gz; \
    test "$(cat /opt/runtime/REVISION)" = "$REVISION"; \
    if ldd /opt/runtime/bin/besprited-document-server | grep "not found"; then exit 1; fi
COPY packaging/install-server.sh packaging/server.lock packaging/server.sha256 /opt/packaging/
RUN sh /opt/packaging/install-server.sh /opt/runtime
COPY --from=client /usr/local/bin/node /usr/local/bin/node
COPY --from=client /app/dist /opt/mcp/dist
COPY --from=client /app/node_modules /opt/mcp/node_modules
COPY references /opt/mcp/references
COPY package.json README.md /opt/mcp/
ENV BESPRITED_ROOT=/opt/runtime BESPRITED_DIR=/opt/runtime/web \
    BESPRITED_WORKER=/opt/runtime/bin/besprited-document-server BESPRITED_STATE_DIR=/state HOME=/tmp
RUN mkdir /state /art && chown 1000:1000 /state /art && chmod 700 /state
USER 1000:1000
WORKDIR /art
ENTRYPOINT ["node", "/opt/mcp/dist/cli.js"]
