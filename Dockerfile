FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Runtime libraries required by Playwright's Chromium headless shell on Debian 12.
# Keep this list explicit: `playwright install --with-deps` installs substantially
# more than this service needs.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fonts-liberation \
        libfontconfig1 \
        libfreetype6 \
        libasound2 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libatspi2.0-0 \
        libcairo2 \
        libcups2 \
        libdbus-1-3 \
        libdrm2 \
        libgbm1 \
        libglib2.0-0 \
        libnspr4 \
        libnss3 \
        libpango-1.0-0 \
        libx11-6 \
        libxcb1 \
        libxcomposite1 \
        libxdamage1 \
        libxext6 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./

# Playwright 1.54's published advisory applies to macOS branded-browser
# reinstall scripts that invoke `curl -k`; this Linux-only bundled Chromium
# headless-shell installation does not execute those scripts.
RUN npm ci --omit=dev --no-audit --no-fund \
    && npx playwright install --only-shell chromium \
    && npm cache clean --force \
    && chown -R node:node /app /ms-playwright

COPY --chown=node:node pdf-webhook-server.js wex-browser-downloader.js failure-email.js ./

USER node

EXPOSE 3053

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD node -e "const r=require('http').get('http://127.0.0.1:'+(process.env.PORT||3053)+'/health',x=>{x.resume();process.exit(x.statusCode===200?0:1)});r.on('error',()=>process.exit(1));r.setTimeout(2000,()=>{r.destroy();process.exit(1)})"

CMD ["node", "pdf-webhook-server.js"]
