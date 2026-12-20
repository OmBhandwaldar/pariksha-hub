# One image for every service, worker, simulator and tool. Node runs the TypeScript directly.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund --ignore-scripts
COPY . .
