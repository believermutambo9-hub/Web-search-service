# Build the React UI and prepare the Node API runtime.
FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json ./
RUN npm install --include=dev --no-audit --no-fund

COPY . .
RUN npm run build
RUN npm prune --omit=dev

# Node 24 supports stripping TypeScript types in the server entrypoint.
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server.ts ./server.ts
COPY --from=build /app/services ./services
COPY --from=build /app/dist ./dist

EXPOSE 3000
CMD ["npm", "start"]
