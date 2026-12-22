# The decryption helper, to run next to BTCPay Server (for example in its docker-compose network).
# It needs HELPER_DELEGATE_KEY and HELPER_TOKEN; see the README.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts && rm -rf .cache
COPY src ./src
USER node
ENV HELPER_HOST=0.0.0.0 HELPER_PORT=8790
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${HELPER_PORT}/health" || exit 1
CMD ["node", "src/main.ts"]
