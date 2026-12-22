# SAK Mail (Next.js 15 + Prisma). Built on the Sir Apollo VM by deploy/vm/deploy.sh.
FROM node:20-alpine
RUN apk add --no-cache openssl
WORKDIR /app

# Dependencies first, so a code-only change reuses this layer instead of reinstalling.
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
# On boot: apply migrations, add the school addresses on a new database, then start.
CMD ["sh", "-c", "npx prisma migrate deploy && npm run db:seed && npm run start"]
