# syntax=docker/dockerfile:1
# Hard-coded Debian (glibc) base; the Supervisor's BUILD_FROM would substitute an Alpine image.
FROM node:26-trixie-slim

# Kept up to date by .github/workflows/update-dependencies.yml.
ARG CLAUDE_CODE_VERSION=2.1.357
ARG YT_DLP_VERSION=2026.12.12

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates jq tini python3 python3-pip; \
    rm -rf /var/lib/apt/lists/*; \
    npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
    pip3 install --no-cache-dir --break-system-packages "yt-dlp==${YT_DLP_VERSION}"

COPY server.js /app/server.js
COPY run.sh /run.sh
RUN chmod +x /run.sh

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/run.sh"]
