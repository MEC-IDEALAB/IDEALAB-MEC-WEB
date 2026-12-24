# IDEALAB MEC Web knowledge base

This is the maintained reference for product scope, user journeys, architecture, security boundaries and delivery status. Use the code and linked evidence to establish what is implemented; a plan or historical check does not prove current or production behavior.

## Start here

- [Product requirements](requirements.md)
- [User journeys and routes](experience.md)
- [Design system and content provenance](design-system.md) · [asset sources](content-sources.md)
- [Architecture and Supabase boundary](architecture.md)
- [Backend readiness and activation gates](backend-readiness.md)
- [Delivery plan and current work](delivery-plan.md)
- [Vercel and PWA delivery](deployment.md)
- [Historical STRIDE threat model](evidence/historical-stride-threat-model-2026-11.md) — source-only; not current findings.

## Feature contracts

- [Projects](projects-contract.md) · [Events](events-contract.md)
- [Work request intake](work-request-intake-contract.md)
- [Lab opening](lab-opening-contract.md) · [Own visits](visit-writes-contract.md)
- [MEC pilot admission](mec-pilot-admission.md)
- [Recovery sessions](recovery-session-contract.md) · [Staff authority](staff-authority-contract.md)

## Supporting records

- [`evidence/`](evidence/): dated test and installation records. Check the revision, environment and stated limitations before citing a result.
- [`research/`](research/): exact metadata, SQL and JSON inputs or outputs consumed by validation scripts. Do not edit these snapshots without updating their consumers and integrity checks.

GitHub Issues and the project board are the task backlog. Keep current status in the delivery plan and link to the existing issue instead of creating another local task list.
