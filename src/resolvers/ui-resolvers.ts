import api, { route } from '@forge/api';
import Resolver from '@forge/resolver';
import { buildSuggestedLanes } from '../core/execution-lanes-planner';
import { runMigrations } from '../db/sql-migrations';
import {
  type CollisionWithIssuesRow,
  FaultlineRepository,
  getCollisionSharedEntityNames,
} from '../db/faultline-repository';
import {
  dismissCollisionAction,
  linkCollisionIssues,
  postCollisionNote,
  previewCollisionNote,
} from '../jira/jira-link-note-dismiss';
import {
  checkIssuePermission,
  checkUserIsAdmin,
  filterVisibleIssueIds,
  validateIssueId,
  validateNonEmptyText,
  validateProjectKeys,
} from '../jira/jira-permission-guard';
import { loadSampleTickets } from '../jira/sample-tickets-loader';
import { getAnalyzer } from '../llm/index';
import { pushAnalyzeJobs } from '../triggers/jira-issue-events';
import { startBacklogScan } from '../consumers/backlog-scan-worker';

const resolver = new Resolver();

interface ResolverContext {
  extension?: {
    issue?: { id?: string; key?: string };
    project?: { key?: string };
  };
}

function getContextIssueId(context: unknown): string {
  const ctx = context as ResolverContext | undefined;
  return validateIssueId(ctx?.extension?.issue?.id);
}

function getContextProjectKey(context: unknown): string | undefined {
  const ctx = context as ResolverContext | undefined;
  const key = ctx?.extension?.project?.key;
  return typeof key === 'string' && key.trim().length > 0
    ? key.trim().toUpperCase()
    : undefined;
}

export interface VisibleCollisionCard {
  readonly id: string;
  readonly entityKey: string;
  readonly sharedEntities: readonly string[];
  readonly verdict: string;
  readonly direction: string;
  readonly confidence: string;
  readonly reason: string;
  readonly suggestedOrder: string;
  readonly selfKey: string;
  readonly selfQuote: string;
  readonly otherKey: string;
  readonly otherSummary: string;
  readonly otherQuote: string;
  readonly updatedAt: number;
}


function toCard(
  row: CollisionWithIssuesRow,
  currentIssueId: string,
): VisibleCollisionCard {
  const isA = String(row.issue_a) === currentIssueId;
  return {
    id: row.id,
    entityKey: row.entity_key,
    sharedEntities: getCollisionSharedEntityNames(row),
    verdict: row.verdict,
    direction: row.direction,
    confidence: row.confidence,
    reason: row.reason,
    suggestedOrder: row.suggested_order,
    selfKey: isA ? row.issue_a_key : row.issue_b_key,
    selfQuote: isA ? row.quote_a : row.quote_b,
    otherKey: isA ? row.issue_b_key : row.issue_a_key,
    otherSummary: isA ? row.issue_b_summary : row.issue_a_summary,
    otherQuote: isA ? row.quote_b : row.quote_a,
    updatedAt: row.updated_at,
  };
}

resolver.define('getIssueCollisions', async (req) => {
  await runMigrations();
  const repo = new FaultlineRepository();
  const analyzer = getAnalyzer();
  const issueId = getContextIssueId(req.context);

  const [issueState, rawCollisions, settings] = await Promise.all([
    repo.getIssueState(issueId),
    repo.listCollisionsForIssue(issueId),
    repo.getSettings(),
  ]);

  const allIds = rawCollisions.flatMap((c) => [
    String(c.issue_a),
    String(c.issue_b),
  ]);
  const visible = await filterVisibleIssueIds(allIds);

  const cards = rawCollisions
    .filter(
      (c) =>
        visible.has(String(c.issue_a)) && visible.has(String(c.issue_b)),
    )
    .map((c) => toCard(c, issueId));

  let uiState: 'waiting' | 'collisions' | 'clean' | 'vague' | 'error' =
    'waiting';
  let badgeLabel = 'Checking';
  let message = 'Analysis in progress';

  if (cards.length > 0) {
    uiState = 'collisions';
    badgeLabel = 'Review';
    message = `${cards.length} potential collision(s) found.`;
  } else if (issueState) {
    if (issueState.analysis_status === 'insufficient_detail') {
      uiState = 'vague';
      badgeLabel = 'Needs detail';
      message =
        'Add specific API fields, database tables, screens, or components so Faultline can check for collisions.';
    } else if (
      issueState.analysis_status === 'error' ||
      issueState.analysis_status === 'budget_exceeded'
    ) {
      uiState = 'error';
      badgeLabel = 'Not checked';
      message =
        issueState.analysis_status === 'budget_exceeded'
          ? 'Daily AI token budget reached.'
          : 'Analysis failed. You can retry.';
    } else if (issueState.analysis_status === 'analyzed') {
      uiState = 'clean';
      badgeLabel = '';
      message = 'No known collisions among checked tickets';
    }
  }

  return {
    state: uiState,
    badgeLabel,
    message,
    isDemo: analyzer.isDemo,
    analyzerLabel: analyzer.label,
    lastCheckedAt: issueState?.updated_at ?? null,
    cards,
    linkTypes: settings.linkTypes,
  };
});

resolver.define('rescanIssue', async (req) => {
  const issueId = getContextIssueId(req.context);
  const canEdit = await checkIssuePermission(issueId, 'EDIT_ISSUES');
  if (!canEdit) {
    return {
      ok: false,
      message: 'You need Edit Issues permission to re-check this ticket.',
    };
  }
  await pushAnalyzeJobs([
    {
      kind: 'upsert',
      issueId,
      eventType: 'faultline:manual:rescan',
    },
  ]);
  return { ok: true, message: 'Queued ticket for re-analysis.' };
});

resolver.define('linkIssues', async (req) => {
  await runMigrations();
  const payload = req.payload as {
    collisionId?: unknown;
    linkTypeName?: unknown;
  };
  return linkCollisionIssues({
    repo: new FaultlineRepository(),
    collisionId: validateNonEmptyText(payload.collisionId, 64),
    linkTypeName: validateNonEmptyText(payload.linkTypeName, 64),
  });
});

resolver.define('dismissCollision', async (req) => {
  await runMigrations();
  const issueId = getContextIssueId(req.context);
  const payload = req.payload as {
    collisionId?: unknown;
    reason?: unknown;
  };
  return dismissCollisionAction({
    repo: new FaultlineRepository(),
    collisionId: validateNonEmptyText(payload.collisionId, 64),
    currentIssueId: issueId,
    reason: validateNonEmptyText(payload.reason, 400),
  });
});

resolver.define('previewNote', async (req) => {
  await runMigrations();
  const issueId = getContextIssueId(req.context);
  const payload = req.payload as { collisionId?: unknown };
  return previewCollisionNote({
    repo: new FaultlineRepository(),
    collisionId: validateNonEmptyText(payload.collisionId, 64),
    currentIssueId: issueId,
  });
});

resolver.define('postNote', async (req) => {
  await runMigrations();
  const payload = req.payload as {
    collisionId?: unknown;
    noteText?: unknown;
  };
  return postCollisionNote({
    repo: new FaultlineRepository(),
    collisionId: validateNonEmptyText(payload.collisionId, 64),
    noteText: validateNonEmptyText(payload.noteText, 2000),
  });
});

resolver.define('getProjectOverview', async (req) => {
  await runMigrations();
  const repo = new FaultlineRepository();
  const analyzer = getAnalyzer();
  const projectKey = getContextProjectKey(req.context);
  if (!projectKey) {
    throw new Error('Project key missing from context');
  }

  const [rawCollisions, isAdmin, latestScan] = await Promise.all([
    repo.listCollisionsForProject(projectKey),
    checkUserIsAdmin(projectKey),
    repo.getLatestScanJob(),
  ]);

  const allIds = rawCollisions.flatMap((c) => [
    String(c.issue_a),
    String(c.issue_b),
  ]);
  const visible = await filterVisibleIssueIds(allIds);
  const visibleRows = rawCollisions.filter(
    (c) => visible.has(String(c.issue_a)) && visible.has(String(c.issue_b)),
  );

  const counts = {
    conflict: 0,
    ordering_dependency: 0,
    duplicate_work: 0,
    benign_overlap: 0,
  };
  for (const row of visibleRows) {
    counts[row.verdict] += 1;
  }

  return {
    projectKey,
    isDemo: analyzer.isDemo,
    analyzerLabel: analyzer.label,
    isAdmin,
    counts,
    latestScan,
    collisions: visibleRows.map((row) => ({
      id: row.id,
      issueAKey: row.issue_a_key,
      issueBKey: row.issue_b_key,
      entityKey: row.entity_key,
      sharedEntities: getCollisionSharedEntityNames(row),
      verdict: row.verdict,
      confidence: row.confidence,
      reason: row.reason,
      suggestedOrder: row.suggested_order,
    })),
  };
});

resolver.define('getSettings', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  const isAdmin = await checkUserIsAdmin(projectKey);
  if (!isAdmin) {
    return { ok: false, message: 'Admin permission required.' };
  }

  const repo = new FaultlineRepository();
  const [settings, linkTypesRes, projectsRes, latestScan] = await Promise.all([
    repo.getSettings(),
    api.asApp().requestJira(route`/rest/api/3/issueLinkType`, {
      headers: { Accept: 'application/json' },
    }),
    api.asUser().requestJira(route`/rest/api/3/project/search?maxResults=50`, {
      headers: { Accept: 'application/json' },
    }),
    repo.getLatestScanJob(),
  ]);

  const availableLinkTypes: string[] = [];
  if (linkTypesRes.ok) {
    const data = (await linkTypesRes.json()) as {
      issueLinkTypes?: Array<{ name?: unknown }>;
    };
    for (const lt of data.issueLinkTypes ?? []) {
      if (typeof lt.name === 'string' && lt.name.length > 0) {
        availableLinkTypes.push(lt.name);
      }
    }
  }

  const accessibleProjects: Array<{ key: string; name: string }> = [];
  if (projectsRes.ok) {
    const data = (await projectsRes.json()) as {
      values?: Array<{ key?: unknown; name?: unknown }>;
    };
    for (const proj of data.values ?? []) {
      if (typeof proj.key === 'string' && typeof proj.name === 'string') {
        accessibleProjects.push({ key: proj.key, name: proj.name });
      }
    }
  }

  return {
    ok: true,
    settings,
    availableLinkTypes,
    accessibleProjects,
    latestScan,
  };
});

resolver.define('saveSettings', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  const isAdmin = await checkUserIsAdmin(projectKey);
  if (!isAdmin) {
    return { ok: false, message: 'Admin permission required.' };
  }

  const payload = req.payload as {
    enabledProjects?: unknown;
    linkTypes?: {
      dependency?: unknown;
      duplicate?: unknown;
      related?: unknown;
    };
    dailyTokenBudget?: unknown;
  };

  const enabledProjects = validateProjectKeys(payload.enabledProjects);
  const dependency = validateNonEmptyText(payload.linkTypes?.dependency, 64);
  const duplicate = validateNonEmptyText(payload.linkTypes?.duplicate, 64);
  const related = validateNonEmptyText(payload.linkTypes?.related, 64);
  const budgetNum = Number(payload.dailyTokenBudget);
  if (!Number.isFinite(budgetNum) || budgetNum <= 0 || budgetNum > 50_000_000) {
    throw new Error('Daily token budget must be a positive number');
  }

  const repo = new FaultlineRepository();
  await repo.saveSettings({
    enabledProjects,
    linkTypes: { dependency, duplicate, related },
    dailyTokenBudget: Math.floor(budgetNum),
  });

  return { ok: true, message: 'Settings saved.' };
});

resolver.define('startScan', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  const isAdmin = await checkUserIsAdmin(projectKey);
  if (!isAdmin) {
    return { ok: false, message: 'Admin permission required.' };
  }

  const repo = new FaultlineRepository();
  const settings = await repo.getSettings();
  const targets =
    settings.enabledProjects.length > 0
      ? settings.enabledProjects
      : projectKey
        ? [projectKey]
        : [];
  return startBacklogScan({ repo, projectKeys: targets });
});

resolver.define('getScanProgress', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  const isAdmin = await checkUserIsAdmin(projectKey);
  if (!isAdmin) {
    return { ok: false, message: 'Admin permission required.' };
  }
  const job = await new FaultlineRepository().getLatestScanJob();
  return { ok: true, job };
});

resolver.define('loadSampleData', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  const isAdmin = await checkUserIsAdmin(projectKey);
  if (!isAdmin || !projectKey) {
    return { ok: false, message: 'Admin permission required.' };
  }
  const res = await loadSampleTickets({ projectKey });
  return {
    ok: true,
    message: `Created ${res.createdKeys.length} sample ticket(s) (${res.skippedExisting} already existed) and queued analysis.`,
    ...res,
  };
});

resolver.define('getSuggestedLanes', async (req) => {
  await runMigrations();
  const projectKey = getContextProjectKey(req.context);
  if (!projectKey) {
    throw new Error('Project key missing from context');
  }
  const payload = req.payload as { issueKeys?: unknown } | undefined;
  const repo = new FaultlineRepository();
  const rawCollisions = await repo.listCollisionsForProject(projectKey);
  const allIds = rawCollisions.flatMap((c) => [
    String(c.issue_a),
    String(c.issue_b),
  ]);
  const visible = await filterVisibleIssueIds(allIds);
  const visibleRows = rawCollisions.filter(
    (c) => visible.has(String(c.issue_a)) && visible.has(String(c.issue_b)),
  );

  const requestedKeys =
    typeof payload?.issueKeys === 'string' && payload.issueKeys.trim().length > 0
      ? payload.issueKeys
          .split(/[\s,]+/)
          .map((k) => k.trim().toUpperCase())
          .filter((k) => /^[A-Z0-9_]+-\d+$/.test(k))
      : [
          ...new Set(
            visibleRows.flatMap((r) => [r.issue_a_key, r.issue_b_key]),
          ),
        ];

  const lanes = buildSuggestedLanes(
    requestedKeys,
    visibleRows.map((r) => ({
      issueA: r.issue_a_key,
      issueB: r.issue_b_key,
      verdict: r.verdict,
      direction: r.direction,
      entityKey: r.entity_key,
    })),
  );

  return { ok: true, lanes };
});

export const handler = resolver.getDefinitions();
