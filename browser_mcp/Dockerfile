# Pinned here rather than via BUILD_FROM: the image needs Debian (glibc + apt)
# for Playwright's Chromium, not the Supervisor's default Alpine base.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DATA_DIR=/data

WORKDIR /app

# Dependencies first for better layer caching. Playwright downloads the
# Chromium build that exactly matches playwright-core (arm64 on a Pi), and
# --with-deps apt-installs the shared libraries and fonts it needs.
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npx playwright-core install --with-deps --only-shell chromium \
    && apt-get update \
    && apt-get install -y --no-install-recommends fonts-noto-color-emoji fonts-noto-cjk ca-certificates \
    && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

COPY app/src ./src

LABEL io.hass.type="addon" io.hass.version="1.1.1"

CMD ["node", "src/server.mjs"]
