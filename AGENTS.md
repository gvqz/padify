# AGENTS.md

Instructions for AI agents (and humans scripting them) working on padify.

## Mandatory first step

**Read [SANDBOX_QUIRKS.md](./SANDBOX_QUIRKS.md) in full before doing any work** — code,
commits, CI, or deployment. It carries the commit-identity policy, the Bun/Node toolchain
split, CI shape, token rules, and deployment quirks. Skipping it has already cost this project
broken commits and red CI.

## If you touch UI

Read [VISUAL_REVIEW.md](./VISUAL_REVIEW.md) — it is the owner-reviewed analysis backlog.
Extend it; do not re-derive design decisions that are already written down, and do not start
UI changes without the owner's approval of a written analysis.

## Non-negotiables (details in SANDBOX_QUIRKS.md)

1. `git config --local user.email "119090177+gvqz@users.noreply.github.com"` before your first
   commit — the identity workflow blocks anything else.
2. Tokens never go into files, commits, or logs — clone/push URLs only.
3. Bun installs, Node 26.15.0 runs the tools (the vitest pools carry `--no-experimental-webstorage`, SANDBOX_QUIRKS §9), `npm run test` (not bun) for vitest.
4. Conventional commits, one concern per commit, CI-parity gates before every push.
5. Design changes need the written analysis approved first.
