# AGENTS.md

Agent guidance for this repo.

## Agent skills

This repo uses the [mattpocock/skills](https://github.com/mattpocock/skills) engineering skills, installed under `.agents/skills/` (lockfile: `skills-lock.json`, update with `npx skills@latest update`).

### Issue tracker

Local markdown — issues and specs live as files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles, label strings equal to role names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the repo root plus `docs/adr/` for decisions. See `docs/agents/domain.md`.
