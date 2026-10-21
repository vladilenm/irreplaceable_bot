# Club assistant implementation plan

> **For agentic workers:** Use subagent-driven-development with task review and a final integration review. The user authorized implementation of all six scenarios and feedback on 21 October 2026.

**Goal:** Extend the deployed material finder with people search, limited report hints, owned follow-up conversations, verified FAQ, topic history search, task clarification and feedback.

**Architecture:** Keep one Telegram worker and PostgreSQL. Explicit invocation routes to bounded tools; PostgreSQL owns sessions, opaque buttons, admission limits, initiative preferences and persisted result delivery. The platform serves a separate authenticated FAQ endpoint without changing materials v1. Existing member matching, material metadata and captured topic messages remain the sources.

**Tech stack:** Existing TypeScript, grammY, PostgreSQL/pgvector, Zod, Vitest, Next.js platform. No new external service or required environment variable.

## Global constraints

- Ordinary messages never call the site or AI. Initiative detects a weekly report with an explicit help request using local rules; the model runs only after its author clicks a button.
- Preserve legacy `#запрос`, digest v3/v4, media delivery, summary schedules and Telegram transport.
- Existing configured topics retain invoked material access; `/assistant_mode off|invoked|pilot` controls explicit disabling and opt-in initiative. Private testing remains owner-only via PRIVATE_TEST_ADMIN_ID.
- Sessions belong to chat/topic/author; fixed 30-minute lifetime, at most three charged steps, replies only to the latest owned assistant response. Opaque callback tokens bind owner/context/message and expire.
- Six charged actions per user and 40 per chat per Moscow day, including pre-upgrade material reservations. One active assistant computation, at most eight pending, 30-second queue deadline and 90-second computation deadline and 180-second total unfinished-request lifetime. At most one chat call and one query embedding per action; no hidden SDK retry. At most 80 chat attempts, 40 embeddings and 2 MiB provider input daily; 64 KiB input/call and 1,200 completion tokens maximum.
- An initiative is due after five minutes, expires at 30 minutes, is sent only 10:00–20:00 Moscow, at most once per club/day and author/week. A direct human reply, edit, disabling the topic or author opt-out cancels it.
- People: successful real web source sync, web-only filtering before top-20, exclude requester, one to three grounded matches, current-source revalidation. Never use mock fallback for assistant.
- History: only the current group topic's retained 90 days, bounded excerpts, actual Telegram source links; no private history lookup or archive import.
- FAQ answers derive from verified platform behavior and paths, carry validity dates and require no LLM. Unsupported club rules or personal account facts are not invented.
- Save final payload before Telegram edit; retry only that result, never restart uncertain AI work. Clean request contents after 24 hours and terminal metadata after seven days. No secrets, questions, profiles or provider output in logs.

## Tasks and ownership

### 1. Durable sessions, budgets, feedback and initiative

Files: `src/assistant/repository.ts`, its tests, additive migration 6 in `src/db/migrations.ts`.

- [x] Write failing PostgreSQL tests for atomic admission, old/new shared quotas, forged/duplicate callbacks, session limits and feedback.
- [x] Implement `PgAssistantRepository`: scoped message/callback admission; mode/preferences; opaque bound actions; persisted results, delivery leases/retries; physical attempt reservations.
- [x] Add report offer scheduling, cancellation, daily/weekly guards and retention tests.
- [x] Verify on dedicated disposable PostgreSQL at localhost:55434, never an existing site/production database.

### 2. Grounded tools and bounded providers

Files: `src/assistant/tools.ts`, `knowledge.ts`, `history.ts`, their tests; additive bounded options in existing member repositories, matching and embedding modules.

- [x] Write failing tests for FAQ validity, same-topic history, web-only matching, source revalidation and invalid model references.
- [x] Implement `createAssistantTools(...).run(input)` for materials/people/history/help/faq and `lookupFaq(query)` for free exact answers.
- [x] Return structured `{status,html,sources,clarification?}`; preserve sources for revalidation before delivery. Expose `beforeAttempt` hooks and AbortSignal for persisted limits.
- [x] Verify provider retries disabled, bounded input/output and timeout behavior without live calls.

### 3. Platform FAQ source

Files in club-site: `src/lib/bot-knowledge/`, `src/app/api/bot/knowledge/route.ts` and tests.

- [x] Ground entries in actual routes and current behavior. Return `{version:1,entries:[{id,aliases,question,answer,path,verifiedAt,validUntil}]}`.
- [x] Write authorization and schema tests; then implement same-token Bearer authentication, 404 disabled, 401 rejected, no-store and no change to materials v1.
- [x] Run site tests, lint, build, diff check; preserve all unrelated site work.

### 4. Invocation, routing and controlled initiative

Files: `src/assistant/gate.ts`, `queue.ts`, `handlers.ts`, `runtime.ts` and tests; integration in `bot.ts`, `persistence.ts`, `application.ts`, `runtime-defaults.ts`.

- [x] Test valid name/mention/hashtag, legacy precedence, unsupported senders, same-owner replies, ambiguous intent menu and report help detection.
- [x] Implement deterministic routing and admin mode/preferences commands. Use menu buttons when text is ambiguous; preserve original task on action switches.
- [x] Wire acknowledge → bounded queue/tool → persisted result → validated edit. Confirm callback promptly; attach feedback and next-action buttons.
- [x] Wire delayed initiative and delivery recovery into start/stop lifecycle. Keep capture after assistant and never capture private requests.
- [x] Test six scenarios end-to-end with fake Telegram/AI, restart recovery, off mode, shutdown and ordinary-message zero-call behavior.

### 5. Release verification and review

- [x] Run bot `npm test`, `npm run typecheck`, `npm run build`, `git diff --check`.
- [x] Review complete changes for correctness and source/owner isolation; fix findings with covering tests.
- [x] Update README, architecture and operations with implemented local behavior, FAQ maintenance, pilot enable/disable and sample messages. Separate historical production evidence from this unreleased change.
- [x] Record exact verified checks and deployment requirements. No claim of live behavior without observed deployment and user-flow evidence.


## Verified local result — 21 October 2026

- Bot: `npm test` with the dedicated disposable PostgreSQL on port 55434 — **65 files, 599 tests passed**. `npm run typecheck`, `npm run build`, `git diff --check` passed.
- Platform: `npm test` — **203 files, 1,588 tests passed**; `npm run lint` and `npm run build` passed. The build includes both `/api/bot/materials` and `/api/bot/knowledge`.
- Cross-repository contract smoke: the actual platform catalogue passed through the built bot knowledge provider — **12 entries, all 56 question/alias lookups and source revalidation passed**, using an in-memory HTTP response and no real network calls.
- Scenario tests use real PostgreSQL and fake Telegram/tools: materials, people, history, help clarification, free FAQ, immediate empty-menu callback, owned continuation, initiative, forged callbacks and feedback. Provider tests separately cover real request construction, bounds, retries, ID validation and source invalidation.
- Independent review findings fixed with regression coverage: terminal-state races, weekly cooldown retention, stale processing, source edits, immediate menu selection, free FAQ actions, settings despite notification limits, ACK shutdown, middleware drain and fenced terminal delivery errors.
- Platform changes for this task are limited to the five new FAQ source, route, test and integration-document files. Pre-existing unrelated platform changes were preserved.
- At the end of implementation, no commit, push, production migration or deploy had been performed. The owner subsequently authorized committing and pushing both repositories to `main` for the existing autodeploy. Local verification and a successful push do not establish live behavior. Rollout: deploy the FAQ endpoint, deploy one bot worker (migration 6 is automatic), test owner DM and a tracked topic; enable initiative separately with `/assistant_mode pilot`.
