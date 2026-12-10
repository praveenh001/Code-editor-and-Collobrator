# Hardened multi-language sandbox image used by Docker Execution Driver
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    nodejs \
    python3 \
    gcc \
    g++ \
    libc6-dev \
    default-jdk-headless \
    golang-go \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /work /src \
  && chown -R 65534:65534 /work

USER 65534:65534
WORKDIR /work
