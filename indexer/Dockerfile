FROM oven/bun:1.4.0

WORKDIR /indexer

COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile
COPY . .

EXPOSE 42069

CMD ["bun", "run", "start"]
