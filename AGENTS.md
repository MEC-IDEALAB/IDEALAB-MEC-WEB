# IDEALAB MEC website guidance

Read `brain/README.md`, `kb/requirements.md`, `kb/architecture.md` and `kb/delivery-plan.md` before dependent changes. Keep project knowledge under `kb/` and maintainer context under `brain/`. Preserve unrelated work and the sibling Grow Flutter application.

Use Node 24 and the npm lockfile. Reuse CSS tokens, accessible components and the approved institutional identity. Public pages contain curated information; member/event/project records require server-verified access. Sample catalogs are explicitly demo data and must not be imported into production or presented as verified stock, pricing or availability.

Supabase is the shared authority. Do not invent an API, bypass RLS, grant authority from client metadata or create an incompatible parallel schema. Shared/production changes require the reviewed architecture/migration gate and specific authorization described in `kb/architecture.md`.

Run current-source checks and real relevant acceptance journeys before application pushes. Do not substitute a public-page check for live account, authorization, persistence or staff workflow verification. Inspect hosted CI and independent review before merge/release. Keep secrets, session data and private member/payment content out of source, logs, issues and test artifacts.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
