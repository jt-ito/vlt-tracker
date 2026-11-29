# ── Stage 1: build the Rust backend ──────────────────────────────────────────
FROM rust:1-slim-bookworm AS build
WORKDIR /src
# index.html, login.html, favicon.svg and static/ are embedded into the binary at compile time
COPY index.html login.html favicon.svg ./
COPY static ./static
COPY server-rs ./server-rs
RUN cd server-rs && cargo build --release

# ── Stage 2: runtime image ───────────────────────────────────────────────────
FROM debian:bookworm-slim
WORKDIR /app

# Runtime libs for Chrome auto-downloaded to /app/data/.chromium/ on first CF bypass use.
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    libnss3 \
    libnspr4 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpango-1.0-0 \
    libcairo2 \
    ca-certificates curl \
    fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /src/server-rs/target/release/vlt-tracker /usr/local/bin/vlt-tracker

EXPOSE 3000
ENV PORT=3000

# Mount a volume here to persist user accounts and sessions across container restarts.
# Example: docker run -v vlt-data:/app/data ...
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://localhost:${PORT}/api/auth/status" || exit 1

CMD ["vlt-tracker"]
