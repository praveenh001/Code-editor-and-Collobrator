FROM node:22-bookworm-slim

ENV NODE_ENV=production

RUN groupadd -g 10001 codesync \
  && useradd -u 10001 -g codesync -m -s /usr/sbin/nologin codesync

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY src ./src

RUN mkdir -p /app/data && chown -R codesync:codesync /app

USER codesync
EXPOSE 3001

CMD ["node", "server.js"]
