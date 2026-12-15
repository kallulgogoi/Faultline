import { buildSuggestedLanes } from '../core/execution-lanes-planner';
import { runMigrations } from '../db/sql-migrations';
import { FaultlineRepository, getCollisionSharedEntityNames } from '../db/faultline-repository';
import { previewCollisionNote } from '../jira/jira-link-note-dismiss';
import {
  checkIssuePermission,
  filterVisibleIssueIds,
  type JiraRequester,
  validateNonEmptyText,
} from '../jira/jira-permission-guard';
import { type AnalyzeIssueJob, pushAnalyzeJobs } from '../triggers/jira-issue-events';

export interface ScoutActionDeps {
  readonly repo: FaultlineRepository;
  readonly requestAsUser?: JiraRequester;
  readonly pushJobs?: (jobs: readonly AnalyzeIssueJob[]) => Promise<void>;
}

function validateProjectKeyInput(raw: unknown): string {
  const text = validateNonEmptyText(raw, 32).toUpperCase();
  if (!/^[A-Z0-9_]{1,32}$/.test(text)) {
    throw new Error('Invalid project key');
  }
  return text;
}

function validateIssueKeyInput(raw: unknown): string {
  const text = validateNonEmptyText(raw, 64).toUpperCase();
  if (!/^[A-Z0-9_]+-\d+$/.test(text)) {
    throw new Error('Invalid issue key');
  }
  return text;
}

export async function scoutGetCollisions(
  payload: { issueKey?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const issueKey = validateIssueKeyInput(payload.issueKey);
  const state = await deps.repo.getIssueStateByKey(issueKey);
  if (!state) {
    return { collisions: [], message: 'No stored analysis for this ticket.' };
  }

  const selfVisible = await filterVisibleIssueIds(
    [String(state.issue_id)],
    deps.requestAsUser,
  );
  if (!selfVisible.has(String(state.issue_id))) {
    return { collisions: [], message: 'Ticket not accessible.' };
  }

  const raw = await deps.repo.listCollisionsForIssue(String(state.issue_id));
  const ids = raw.flatMap((c) => [String(c.issue_a), String(c.issue_b)]);
  const visible = await filterVisibleIssueIds(ids, deps.requestAsUser);

  const collisions = raw
    .filter((c) => visible.has(String(c.issue_a)) && visible.has(String(c.issue_b)))
    .map((c) => {
      const isA = String(c.issue_a) === String(state.issue_id);
      return {
        collisionId: c.id,
        verdict: c.verdict,
        entityKey: c.entity_key,
        sharedEntities: getCollisionSharedEntityNames(c),
        confidence: c.confidence,
        otherTicket: isA ? c.issue_b_key : c.issue_a_key,
        reason: c.reason,
        suggestedOrder: c.suggested_order,
        selfQuote: isA ? c.quote_a : c.quote_b,
        otherQuote: isA ? c.quote_b : c.quote_a,
      };
    });

  return { issueKey, collisions };
}

export async function scoutGetFootprint(
  payload: { issueKey?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const issueKey = validateIssueKeyInput(payload.issueKey);
  const state = await deps.repo.getIssueStateByKey(issueKey);
  if (!state) {
    return { entries: [], message: 'No stored footprint for this ticket.' };
  }

  const visible = await filterVisibleIssueIds(
    [String(state.issue_id)],
    deps.requestAsUser,
  );
  if (!visible.has(String(state.issue_id))) {
    return { entries: [], message: 'Ticket not accessible.' };
  }

  const rows = await deps.repo.getCurrentFootprints(String(state.issue_id));
  return {
    issueKey,
    analysisStatus: state.analysis_status,
    entries: rows.map((r) => ({
      entity: r.entity_key,
      entityType: r.entity_type,
      operation: r.operation,
      assumption: r.assumption,
    })),
  };
}

export async function scoutPlanLanes(
  payload: { issueKeys?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const rawList = validateNonEmptyText(payload.issueKeys, 1000);
  const keys = [
    ...new Set(
      rawList
        .split(/[\s,]+/)
        .map((k) => k.trim().toUpperCase())
        .filter((k) => /^[A-Z0-9_]+-\d+$/.test(k)),
    ),
  ];
  if (keys.length === 0) {
    return { steps: [], message: 'No valid issue keys provided.' };
  }

  const states = (
    await Promise.all(keys.map((k) => deps.repo.getIssueStateByKey(k)))
  ).filter((s): s is NonNullable<typeof s> => s !== null);

  const visible = await filterVisibleIssueIds(
    states.map((s) => String(s.issue_id)),
    deps.requestAsUser,
  );
  const visibleStates = states.filter((s) => visible.has(String(s.issue_id)));
  const visibleKeys = visibleStates.map((s) => s.issue_key);

  const allCollisions = (
    await Promise.all(
      visibleStates.map((s) => deps.repo.listCollisionsForIssue(String(s.issue_id))),
    )
  ).flat();

  const pairIds = allCollisions.flatMap((c) => [
    String(c.issue_a),
    String(c.issue_b),
  ]);
  const pairVisible = await filterVisibleIssueIds(pairIds, deps.requestAsUser);
  const deduped = new Map<string, (typeof allCollisions)[number]>();
  for (const c of allCollisions) {
    if (pairVisible.has(String(c.issue_a)) && pairVisible.has(String(c.issue_b))) {
      deduped.set(c.id, c);
    }
  }

  return buildSuggestedLanes(
    visibleKeys,
    [...deduped.values()].map((r) => ({
      issueA: r.issue_a_key,
      issueB: r.issue_b_key,
      verdict: r.verdict,
      direction: r.direction,
      entityKey: r.entity_key,
    })),
  );
}

export async function scoutDraftNote(
  payload: { collisionId?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const collisionId = validateNonEmptyText(payload.collisionId, 64);
  const row = await deps.repo.getCollisionById(collisionId);
  if (!row) {
    return { ok: false, message: 'Collision not found or not accessible.' };
  }
  return previewCollisionNote({
    repo: deps.repo,
    collisionId,
    currentIssueId: String(row.issue_a),
    requestAsUser: deps.requestAsUser,
  });
}


export async function scoutExplainConflict(
  payload: { collisionId?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const collisionId = validateNonEmptyText(payload.collisionId, 64);
  const row = await deps.repo.getCollisionById(collisionId);
  if (!row) {
    return { found: false, message: 'Collision not found or not accessible.' };
  }

  const visible = await filterVisibleIssueIds(
    [String(row.issue_a), String(row.issue_b)],
    deps.requestAsUser,
  );
  if (
    !visible.has(String(row.issue_a)) ||
    !visible.has(String(row.issue_b))
  ) {
    return { found: false, message: 'Collision not found or not accessible.' };
  }

  return {
    found: true,
    collisionId: row.id,
    verdict: row.verdict,
    direction: row.direction,
    ticketA: { key: row.issue_a_key, summary: row.issue_a_summary },
    ticketB: { key: row.issue_b_key, summary: row.issue_b_summary },
    sharedEntities: getCollisionSharedEntityNames(row),
    reason: row.reason,
    evidence: { ticketA: row.quote_a, ticketB: row.quote_b },
    suggestedOrder: row.suggested_order,
    confidence: row.confidence,
    state: row.state,
  };
}

export async function scoutGetProjectRisks(
  payload: { projectKey?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const projectKey = validateProjectKeyInput(payload.projectKey);
  const raw = await deps.repo.listCollisionsForProject(projectKey);
  if (raw.length === 0) {
    return {
      projectKey,
      totalCollisions: 0,
      counts: { conflict: 0, ordering_dependency: 0, duplicate_work: 0, benign_overlap: 0 },
      highestPriority: [],
      message: 'No stored active collisions for this project.',
    };
  }

  const ids = raw.flatMap((row) => [String(row.issue_a), String(row.issue_b)]);
  const visible = await filterVisibleIssueIds(ids, deps.requestAsUser);
  const rows = raw.filter(
    (row) => visible.has(String(row.issue_a)) && visible.has(String(row.issue_b)),
  );
  const counts = {
    conflict: 0,
    ordering_dependency: 0,
    duplicate_work: 0,
    benign_overlap: 0,
  };
  for (const row of rows) {
    counts[row.verdict] += 1;
  }

  return {
    projectKey,
    totalCollisions: rows.length,
    counts,
    highestPriority: rows
      .filter((row) => row.verdict !== 'benign_overlap')
      .slice(0, 20)
      .map((row) => ({
        collisionId: row.id,
        ticketA: row.issue_a_key,
        ticketB: row.issue_b_key,
        verdict: row.verdict,
        confidence: row.confidence,
        sharedEntities: getCollisionSharedEntityNames(row),
        reason: row.reason,
        suggestedOrder: row.suggested_order,
      })),
  };
}

export async function scoutCheckIssue(
  payload: { issueKey?: unknown },
  deps: ScoutActionDeps = { repo: new FaultlineRepository() },
): Promise<unknown> {
  const issueKey = validateIssueKeyInput(payload.issueKey);
  const state = await deps.repo.getIssueStateByKey(issueKey);
  if (!state) {
    return { ok: false, message: 'Ticket not found or not in an enabled project.' };
  }
  const canEdit = await checkIssuePermission(
    String(state.issue_id),
    'EDIT_ISSUES',
    deps.requestAsUser,
  );
  if (!canEdit) {
    return { ok: false, message: 'Permission denied.' };
  }
  const push = deps.pushJobs ?? pushAnalyzeJobs;
  await push([
    {
      kind: 'upsert',
      issueId: String(state.issue_id),
      eventType: 'faultline:scout:check',
    },
  ]);
  return { ok: true, message: `Queued ${issueKey} for analysis.` };
}

export async function getCollisionsHandler(payload: { issueKey?: unknown }) {
  await runMigrations();
  return scoutGetCollisions(payload);
}

export async function getFootprintHandler(payload: { issueKey?: unknown }) {
  await runMigrations();
  return scoutGetFootprint(payload);
}

export async function planLanesHandler(payload: { issueKeys?: unknown }) {
  await runMigrations();
  return scoutPlanLanes(payload);
}

export async function draftNoteHandler(payload: { collisionId?: unknown }) {
  await runMigrations();
  return scoutDraftNote(payload);
}

export async function checkIssueHandler(payload: { issueKey?: unknown }) {
  await runMigrations();
  return scoutCheckIssue(payload);
}

export async function explainConflictHandler(payload: { collisionId?: unknown }) {
  await runMigrations();
  return scoutExplainConflict(payload);
}

export async function getProjectRisksHandler(payload: { projectKey?: unknown }) {
  await runMigrations();
  return scoutGetProjectRisks(payload);
}
