FROM node:22-alpine

WORKDIR /app

# Zero third-party runtime dependencies: copy only runtime assets
COPY package.json server.js hub-core.js hub-bridge.js wait-message.js mcp-server.js cli.js .env.example ./
COPY bin ./bin
COPY src ./src
COPY public ./public
COPY scripts/setup.js ./scripts/setup.js
COPY skill ./skill

RUN mkdir -p /app/data && chown -R node:node /app

USER node

VOLUME ["/app/data"]

ENV HOST=0.0.0.0
ENV PORT=3899
ENV HUB_DATA_DIR=/app/data

EXPOSE 3899

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3899)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
