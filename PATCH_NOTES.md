# FAULTLINE MCP integration patch

Based on the `review(1).zip` source and the previously applied corrective patch at commit `8b8ca64`.

## Files included
- `manifest.yml`: adds the Forge `rovo:mcp` module, five MCP action registrations, and `app.rovo` discovery metadata. Existing `rovo:agent`, Jira modules, triggers, SQL and LLM configuration are retained.
- `src/actions/rovo-scout-actions.ts`: adds `explain_conflict` and `get_project_risks` read-only handlers. Existing collision, footprint and lane handlers are reused.
- `test/scout-actions.test.ts`: adds permission-filtering tests for the two new handlers.
- `README.md`: documents the MCP tools and deployment/test steps.

## Tools exposed
- `find_collisions(issueKey)`
- `get_footprint(issueKey)`
- `explain_conflict(collisionId)`
- `suggest_work_order(issueKeys)`
- `get_project_risks(projectKey)`

No Haiku/Sonnet pipeline, database schema, extraction code, or existing Scout action was replaced. The MCP tools call existing stored-intelligence handlers; they do not run the LLM pipeline again.

## Validation in patch preparation environment
- Manifest YAML parsed successfully.
- All five MCP tool keys resolve to manifest actions and Forge functions.
- `app.rovo` metadata fields and length limits checked.
- TypeScript source and test files passed syntax transpilation.
- Full lint/typecheck/Vitest/Forge CLI checks were not run here because the package dependencies and Forge CLI were not installed in this environment. Run the normal project checks after applying.
