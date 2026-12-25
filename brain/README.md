# Project brain

This file is the short maintainer and coding-agent entry point. Product decisions and evidence live in the [knowledge base](../kb/README.md); this folder must not copy them.

## Project shape

- `src/app`: Next.js routes, layouts and server actions.
- `src/components`: shared interface and navigation.
- `src/features`: project, event, profile and request modules.
- `src/lib`: configuration, verified sessions, account checks and security helpers.
- `supabase`: reviewed contracts, validation SQL and database tests.
- `scripts`: local boundary and browser acceptance checks.
- `kb`: requirements, contracts, delivery status and scoped evidence.

## Rules for changes

1. Supabase and verified server sessions remain the authority for identity and private records. Client fields are consistency checks or user input, never role or account authority.
2. Keep the Grow Flutter client compatible. Do not create a parallel schema or replay old Grow migrations to make the website tests pass.
3. Keep member and operational features gated until cross-client, authorization and persistence acceptance passes. Local UI checks do not establish production readiness.
4. A Server Action is an untrusted entry point: authenticate, authorize, validate its inputs and return only the data its UI needs.
5. Treat uncertain mutations as unresolved until an authoritative server receipt or recovery contract resolves them. Do not clear recovery data just because a request failed or timed out.
6. Keep SQL candidates separate from production migrations. Verify the target, ledger, permissions, compatibility and rollback before any separately approved shared change.
7. Preserve dirty work. Integrate one feature slice at a time, run the relevant checks, and report skipped or blocked acceptance explicitly.

Before changing a feature, read the relevant [requirements](../kb/requirements.md), [architecture](../kb/architecture.md), [contract](../kb/README.md#feature-contracts) and [delivery status](../kb/delivery-plan.md). For Next.js APIs, read the installed guide under `node_modules/next/dist/docs/`.
