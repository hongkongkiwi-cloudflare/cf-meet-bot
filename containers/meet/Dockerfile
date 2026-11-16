FROM --platform=linux/amd64 rust:1.93-bookworm AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates/capture-agent ./crates/capture-agent
RUN cargo build --locked --release -p capture-agent

FROM --platform=linux/amd64 debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates chromium chromium-sandbox pulseaudio pulseaudio-utils ffmpeg tini fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 capture \
    && mkdir -p /data/transcripts /run/capture \
    && chown -R capture:capture /data /run/capture
COPY --from=builder /build/target/release/capture-agent /usr/local/bin/capture-agent
USER capture
WORKDIR /home/capture
ENV CAPTURE_BIND=0.0.0.0:8080 \
    CAPTURE_OUTPUT_DIR=/data/transcripts \
    XDG_RUNTIME_DIR=/run/capture
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/capture-agent"]
