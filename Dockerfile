# Image for running the OrderFood MCP server over Streamable HTTP in a
# container (Lee's NAS). The server is one bundled file; nothing else from the
# workspace is needed at run time.
FROM node:22-alpine AS build
WORKDIR /src
RUN npm install -g pnpm@9
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:22-alpine
COPY --from=build /src/packages/mcp-server/dist/http.js /app/http.mjs
# Credentials live in $HOME/.orderfood: mount a volume at /data.
ENV HOME=/data \
    ORDERFOOD_MCP_HOST=0.0.0.0 \
    ORDERFOOD_MCP_PORT=3000
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1
CMD ["node", "/app/http.mjs"]
