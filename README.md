# Faultline

**Find the collision before anyone writes the code.**

Faultline is an Atlassian Forge app for Jira Cloud that detects potential collisions (conflicts, ordering dependencies, and duplicate work) across open tickets before implementation begins.

## Architecture

- **Triggers (`src/triggers/`)**: Listen to `avi:jira:created:issue`, `avi:jira:updated:issue`, and `avi:jira:deleted:issue` with `ignoreSelf: true`, queuing background work.
- **Async Consumers (`src/consumers/`)**:
  - `analyze-issue`: Runs Stage 1 (footprint extraction), Stage 2 (deterministic entity candidate matching), Stage 3 (riskiest-pair classification with daily token budget & retries), and Stage 4 (exact-quote verification).
  - `scan-backlog`: Pages through open issues in enabled projects in batches of 20 (single running scan at a time).
- **Pure Core (`src/core/`)**: ADF-to-text, entity normalization & aliases, SHA-256 content hashing, chapter 13.2 rule table, candidate ranking, pair ordering, and suggested execution lanes (`buildSuggestedLanes`) — zero Forge imports, unit-tested.
- **AI Boundary (`src/llm/`)**: `ForgeLlmAnalyzer` using `@forge/llm` (`claude-haiku-5-5` for footprint extraction and `claude-sonnet-5-5` for collision classification) wrapped by strict schema and exact-quote validators.
- **Database (`src/db/`)**: Forge SQL (`mysql` engine) with repeatable migrations, versioned footprint writes, one record per canonical ticket pair, and code-level cascade deletes.
- **UI Kit (`src/frontend/`)**:
  - `jira:issueContext` side panel: all 5 states (Checking, Review, Clean, Needs detail, Not checked), evidence cards, and user-confirmed Link / Add Note (quotes omitted by default) / Dismiss actions.
  - `jira:projectPage`: Overview, Collisions, Lanes, and admin-only Settings (enabled projects, link types, daily budget, backlog scan, idempotent sample tickets).
- **Rovo Agent (`src/actions/scout.ts`)**: `Faultline Scout` with `get-collisions`, `get-footprint`, `plan-lanes`, `draft-note`, and `check-issue`. All core features work without Rovo.

## Setup & Verification

```bash
npm install
npm run typecheck
npm run lint
npm test
forge lint
forge deploy -e development
forge install --site <your-site>.atlassian.net --product jira --environment development
```

### Demo Quickstart

1. Open any enabled project → **Faultline** → **Settings** (Jira/Project Admin only).
2. Add your project key(s) to **Enabled project keys** and click **Save settings**.
3. Click **Load sample tickets** (idempotent; creates 4 tickets covering conflict, ordering dependency, and harmless overlap, and queues them directly).
4. Open the created tickets' **Faultline** side panel or check **Overview / Collisions / Lanes** on the project page.

### App Sharing

- App ID: `ari:cloud:ecosystem::app/dc9ebc7d-5fcc-4f59-9fc5-850de5e16868`
- To share with judges, enable app sharing in the Atlassian Developer Console (`forge console`) and distribute the generated installation link.

## Known Limits (MVP)

- Reads ticket **summary** and **description** only (not comments, attachments, or linked repositories).
- Runs `@forge/llm` (`claude-haiku-5-5` + `claude-sonnet-5-5`) inside Forge; requires the `llm` module in `manifest.yml`.
- Works within a single Jira Cloud site; `"No known collisions"` means no overlap was detected in checked fields, not a guarantee of safety.
- Tested in English first; non-English quality with live LLMs is unverified.
- Requires `read:jira-work`, `write:jira-work`, and `storage:app` scopes; Rovo features require a site with Rovo enabled.
