# IDEALAB MEC Web

The public website and member workspace for IDEALAB at Model Engineering College. The application is built with Next.js, React, TypeScript, and Supabase.

## Project status

Public pages and local previews are available. Member accounts and several database-backed workflows remain behind release gates. Check the [delivery plan](kb/delivery-plan.md) for verified status and open work; historical test records do not establish current production behavior.

## Run locally

Requirements: Node.js 24 and npm.

```sh
npm ci
npm run dev -- --port 3015
```

Copy `.env.example` to `.env.local` when local configuration is needed. Keep credentials out of source control. The development server binds to `127.0.0.1` by default.

## Verify changes

```sh
npm run lint
npm run typecheck
npm run test:boundaries
node scripts/check-docs.mjs
```

Browser, database, and acceptance checks are listed in `package.json`. Run only the checks relevant to the change and read their environment requirements before using them.

## Repository map

- `src/app/` — routes, layouts, and route actions
- `src/components/` — shared interface components
- `src/features/` — feature-specific UI and behavior
- `src/lib/` — shared application and security helpers
- `supabase/` — schema, migrations, validation, and database tests
- `scripts/` — CI checks and local test runners
- `.github/` — workflows, issue templates, and contribution metadata
- `kb/` — maintained product, architecture, release, and evidence reference
- `brain/` — concise orientation and maintainer guidance

Start with the [knowledge base](kb/README.md) and [maintainer guide](brain/README.md).
