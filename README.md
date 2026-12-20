# AV Brothers — Standalone Backend

Independent backend workspace containing the NestJS REST API, Prisma ORM schema/migrations, BullMQ background worker, and local database/Redis infrastructure.

## Folder Structure

| Folder / File | Role | Local Port |
| :--- | :--- | :--- |
| **`api/`** | NestJS 10 REST API + Prisma ORM (`@av/backend`) | `4000` |
| **`worker/`** | BullMQ background job processor (`@av/worker`) | — |
| **`scripts/`** | Database init SQL & k6 load test script | — |
| **`docker/`** | Production `Dockerfile.backend` | — |
| **`docker-compose.yml`** | Local PostgreSQL 16, Redis 7, pgAdmin, MailDev | `5432`, `6379`, `5050`, `1080` |
| **`render.yaml`** | Render production deployment blueprint | `10000` |

## Quick Start

```bash
pnpm install
pnpm docker:up
pnpm db:generate
cd api && npx prisma migrate deploy && npx prisma db seed && cd ..
pnpm dev
```

## Common Commands

```bash
pnpm dev            # Run API + Worker in parallel
pnpm dev:api        # Run NestJS API only (http://localhost:4000/v1)
pnpm dev:worker     # Run BullMQ Worker only
pnpm type-check     # Type-check API & Worker
pnpm test           # Run backend Jest unit tests
pnpm build          # Build API & Worker
```
