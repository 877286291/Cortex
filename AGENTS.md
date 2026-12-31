# AGENTS.md

Agent guidance for this repo.

## Docker image retention

After each successful Cortex deployment, verify service health and functionality before cleanup. For each deployed Cortex image repository, retain the running version and exactly one previous known-good version for rollback when available. Count distinct image IDs, not tags. Remove older local release images only from that repository. Never force removal of images referenced by containers or prune unrelated images.

## Frontend delivery

After every frontend change, run `npm run build` from the frontend directory and deploy the resulting production build to the Cortex frontend on port 3004 (`cortex-frontend.service`). Preserve the previous working build for rollback.

Before reporting completion, verify that the service is healthy and use a browser against port 3004 to confirm the changed page or interaction works as requested. If verification fails, fix the issue, rebuild, redeploy and verify again. If blocked, restore the previous working build when needed and report what remains unverified.

## Agent skills

This repo uses the [mattpocock/skills](https://github.com/mattpocock/skills) engineering skills, installed under `.agents/skills/` (lockfile: `skills-lock.json`, update with `npx skills@latest update`).

### Issue tracker

Local markdown — issues and specs live as files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles, label strings equal to role names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root plus `docs/adr/` for decisions. See `docs/agents/domain.md`.
