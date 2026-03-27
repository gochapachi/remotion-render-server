# ──────────────────────────────────────────────────────────────
# Remotion Render Server — Docker Image
# Runs on Coolify as a self-hosted video rendering API
# ──────────────────────────────────────────────────────────────

FROM node:20-bookworm-slim AS base

# Install Chromium and dependencies for Remotion headless rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-noto-color-emoji \
    fonts-noto-cjk \
    fonts-freefont-ttf \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Set Chromium path for Remotion
ENV CHROME_BIN=/usr/bin/chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

WORKDIR /app

# ──────────────────────────────────────────────────────────────
# Install dependencies
# ──────────────────────────────────────────────────────────────
COPY package.json ./
RUN npm install --production=false

# ──────────────────────────────────────────────────────────────
# Copy source and build
# ──────────────────────────────────────────────────────────────
COPY tsconfig.json ./
COPY src/ ./src/

RUN npx tsc

# ──────────────────────────────────────────────────────────────
# Create runtime directories
# ──────────────────────────────────────────────────────────────
RUN mkdir -p /app/renders /app/exports

# ──────────────────────────────────────────────────────────────
# Runtime
# ──────────────────────────────────────────────────────────────
ENV NODE_ENV=production
ENV PORT=3100
ENV MAX_RENDER_TIME=600

EXPOSE 3100

CMD ["node", "dist/server.js"]
