# provider.ai-api

Provider.ai API built with Node.js, TypeScript, Fastify and PostgreSQL.

## Getting started

Use Node.js 22 or newer and Docker for the local PostgreSQL database.

```bash
npm ci
cp .env.example .env
docker compose up -d postgres
```

Set `DATABASE_URL` to your PostgreSQL connection string and replace `AUTH_SECRET` with a random secret of at least 32 characters in `.env`.

```bash
npm run db:migrate
npm run dev
```

The API listens on http://127.0.0.1:4000 by default. Set `WEB_ORIGIN` to the separately deployed web application's origin. Optional Xero integration settings are documented in `.env.example`.

## Checks and build

```bash
npm run typecheck
npm test
npm run build
npm start
```

SQL migrations are in `drizzle/`. Use `npm run db:seed` only when you intend to seed development data. Keep credentials in local environment files or deployment secrets.
