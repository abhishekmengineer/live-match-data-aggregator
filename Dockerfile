# One image for the aggregator and both mocks (they share the code base).
# Two targets:
#   app  (default) - production dependencies only, runs as the non-root `node` user
#   test           - adds devDependencies (supertest) and runs the test suite
FROM node:22-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS test
RUN npm ci && npm cache clean --force
COPY . .
CMD ["npm", "test"]

FROM base AS app
ENV NODE_ENV=production
RUN npm ci --omit=dev && npm cache clean --force
COPY . .
USER node
EXPOSE 3000 4000
CMD ["node", "src/server.js"]
