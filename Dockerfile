FROM node:26-bookworm-slim

ENV NODE_ENV=production \
    SMENA_DATA_DIR=/data \
    SMENA_HOST=0.0.0.0 \
    SMENA_PORT=3000

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public
COPY docs ./docs

RUN mkdir -p /data && chown -R node:node /app /data

USER node
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "src/cli.js", "serve"]
