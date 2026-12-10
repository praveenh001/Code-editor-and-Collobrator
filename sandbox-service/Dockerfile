FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    gcc \
    g++ \
    libc6-dev \
    default-jdk-headless \
    golang-go \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 10001 sandbox \
  && useradd -u 10001 -g sandbox -m -s /usr/sbin/nologin sandbox

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./

RUN mkdir -p /tmp/codesync-runner && chown -R sandbox:sandbox /tmp/codesync-runner /app

USER sandbox
EXPOSE 4001

CMD ["node", "server.js"]
