# Faultline

**Find the collision before anyone writes the code.**

Faultline is an Atlassian Forge app for Jira Cloud that detects potential collisions (conflicts, ordering dependencies, and duplicate work) across open tickets before implementation begins.

## Architecture

- **Triggers (`src/triggers/`)**: Listen to `avi:jira:created:issue`, `avi:jira:updated:issue`, and `avi:jira:deleted:issue` with `ignoreSelf: true`, queuing background work.
- **Async Consumers (`src/consumers/`)**:
  - `analyze-issue`: Runs Stage 1 (individual-ticket footprint extraction), Stage 2 (indexed entity matching, pair aggregation and deterministic ranking), Stage 3 (one classification request per shortlisted ticket pair with all shared footprint relationships), and Stage 4 (exact-quote verification). Daily token estimates, usage tracking and retries are applied around both LLM calls.
  - `scan-backlog`: Pages through open issues in enabled projects in batches of 20 (single running scan at a time).
- **Pure Core (`src/core/`)**: ADF-to-text, entity normalization & aliases, SHA-256 content hashing, conservative operation rules, distinct-pair ranking, classification contracts, and suggested execution lanes (`buildSuggestedLanes`) — zero Forge imports, unit-tested. Obvious read/read overlaps are filtered only when entity types and normalized assumptions match exactly; uncertain pairs remain candidates.
- **AI Boundary (`src/llm/`)**: `ForgeLlmAnalyzer` using `@forge/llm` (`claude-haiku-5-5` for footprint extraction and `claude-sonnet-5-5` for pair-level collision classification), wrapped by strict output, shared-entity and exact-quote validators.
- **Database (`src/db/`)**: Forge SQL (`mysql` engine) with repeatable migrations, versioned footprint writes, one record per canonical ticket pair, all shared footprint relationships stored as serialized JSON on the collision row, daily usage tracking, and code-level cascade deletes.
- **UI Kit (`src/frontend/`)**:
  - `jira:issueContext` side panel: all 5 states (Checking, Review, Clean, Needs detail, Not checked), evidence cards, and user-confirmed Link / Add Note (quotes omitted by default) / Dismiss actions.
  - `jira:projectPage`: Overview, Collisions, Lanes, and admin-only Settings (enabled projects, link types, daily budget, backlog scan, idempotent sample tickets).
- **Rovo Agent (`src/actions/rovo-scout-actions.ts`)**: `Faultline Scout` with `get-collisions`, `get-footprint`, `plan-lanes`, `draft-note`, and `check-issue`. All core features work without Rovo.

## Setup & Verification

```bash
npm ci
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
- Runs `@forge/llm` (`claude-haiku-5-5` + `claude-sonnet-5-5`) inside Forge; requires the `llm` module in `manifest.yml`. Check model status before releases because Forge model availability can change.
- Works within a single Jira Cloud site; `"No known collisions"` means no overlap was detected in checked fields, not a guarantee of safety.
- Tested in English first; non-English quality with live LLMs is unverified. Full live Forge/Jira end-to-end verification is still required before production use.
- MCP exposure is an optional extension and is not required for the core detection pipeline.
- Requires `read:jira-work`, `write:jira-work`, and `storage:app` scopes; Rovo features require a site with Rovo enabled.

## FAULTLINE MCP tools

The Forge `rovo:mcp` module exposes five read-only tools backed by the existing FAULTLINE actions:

- `find_collisions(issueKey)` — retrieves stored collision findings for a Jira issue.
- `get_footprint(issueKey)` — retrieves validated footprints for a Jira issue.
- `explain_conflict(collisionId)` — returns the stored verdict, shared entities, verified evidence, and suggested order.
- `suggest_work_order(issueKeys)` — returns suggested execution order and parallel lanes.
- `get_project_risks(projectKey)` — summarizes visible, active project collisions by verdict.

These tools read stored FAULTLINE intelligence; they do not invoke Haiku or Sonnet again. Jira issue visibility is checked before returning ticket-level results. The existing Rovo Scout agent and actions remain available independently.

### Deploy and test MCP

1. Run `forge lint` and the project checks (`npm run lint`, `npm run typecheck`, `npm test`).
2. Deploy the development environment with `forge deploy -e development`.
3. Upgrade the existing demo-site installation with `forge install --upgrade --site one-atlas-tkcc.atlassian.net --product jira --environment development` and approve any requested scope changes.
4. In Rovo Studio, create a custom agent and add the five FAULTLINE MCP tools.
5. Test with an issue key that has stored analysis, a known collision ID, and project key `DEMO`.

For third-party MCP clients, external exposure is disabled by default and must be enabled by a site/org admin under Atlassian Administration → Apps → Sites → Connected apps → FAULTLINE → Tools. The Forge MCP endpoint is `https://mcp.atlassian.com/forge/dc9ebc7d-5fcc-4f59-9fc5-850de5e16868`; connecting clients complete Atlassian OAuth consent.
