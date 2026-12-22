# Advent's feature checker (server.mjs): opencode, read-only, on strangers'
# repos. Its own deployment, with no secrets but its own.
FROM node:22-bookworm-slim

# git (bare clones), ripgrep (opencode's grep and glob; otherwise it downloads
# one at run time), CA certificates
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# opencode, pinned and checked
ARG OPENCODE_VERSION=2.2.0
ARG OPENCODE_SHA256=6d597970a8cc448f1b9a9f645532584b339dd3ab9583bb5f063f13d83e54768f
RUN curl -fsSL -o /tmp/opencode.tgz "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
 && echo "${OPENCODE_SHA256}  /tmp/opencode.tgz" | sha256sum -c - \
 && tar -xzf /tmp/opencode.tgz -C /usr/local/bin opencode \
 && chmod 755 /usr/local/bin/opencode \
 && rm /tmp/opencode.tgz \
 && apt-get purge -y curl && apt-get autoremove -y

WORKDIR /app
COPY server.mjs gitHosts.mjs opencode.json ./

# an unprivileged user, whose home holds opencode's cache and sessions
RUN useradd --uid 10001 --create-home --home-dir /home/checker checker
USER 10001
ENV NODE_ENV=production \
    PORT=8080 \
    OPENCODE_BIN=/usr/local/bin/opencode \
    OPENCODE_HOME=/home/checker
EXPOSE 8080
CMD ["node", "server.mjs"]
