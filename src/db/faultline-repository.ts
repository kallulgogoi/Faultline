import { randomUUID } from 'node:crypto';
import { sql, type Result } from '@forge/sql';
import {
  type CollisionDirection,
  type CollisionVerdict,
  type ConfidenceLevel,
  type EntityType,
  type FootprintEntry,
  type Operation,
  type SharedEntityMatch,
  type TokenUsage,
} from '../core/contracts';
import { canonicalPair } from '../core/collision-rules-and-ranking';

export interface BoundStatement<T> {
  execute(): Promise<Result<T>>;
}

export interface PreparedStatement<T> {
  bindParams(...args: unknown[]): BoundStatement<T>;
}

export interface SqlExecutor {
  prepare<T>(query: string): PreparedStatement<T>;
}

export interface IssueStateRow {
  issue_id: number | string;
  issue_key: string;
  project_key: string;
  summary: string;
  description_text: string;
  content_hash: string;
  footprint_version: number;
  analysis_status: string;
  is_open: number | boolean;
  updated_at: number;
}

export interface FootprintRow {
  id: string;
  issue_id: number | string;
  version: number;
  entity_key: string;
  entity_type: EntityType;
  operation: Operation;
  assumption: string;
  quote: string;
}

export interface CandidateFootprintRow extends FootprintRow {
  issue_key: string;
  project_key: string;
  summary: string;
  description_text: string;
  content_hash: string;
}

export type CollisionState = 'active' | 'stale' | 'dismissed';

export interface CollisionRow {
  id: string;
  issue_a: number | string;
  issue_b: number | string;
  entity_key: string;
  verdict: CollisionVerdict;
  direction: CollisionDirection;
  suggested_order: string;
  reason: string;
  confidence: ConfidenceLevel;
  quote_a: string;
  quote_b: string;
  shared_entities_json?: string | null;
  hash_a: string;
  hash_b: string;
  state: CollisionState;
  updated_at: number;
}

export interface UsageDailyRow {
  usage_date: string;
  input_tokens: number;
  output_tokens: number;
  calls_count: number;
}

export interface LinkTypeMapping {
  readonly dependency: string;
  readonly duplicate: string;
  readonly related: string;
}

export interface AppSettings {
  readonly enabledProjects: readonly string[];
  readonly linkTypes: LinkTypeMapping;
  readonly dailyTokenBudget: number;
}


export function getCollisionSharedEntityNames(
  row: Pick<CollisionRow, 'entity_key' | 'shared_entities_json'>,
): string[] {
  const names = new Set<string>([row.entity_key]);

  if (!row.shared_entities_json) {
    return [...names];
  }

  try {
    const parsed: unknown = JSON.parse(row.shared_entities_json);

    if (!Array.isArray(parsed)) {
      return [...names];
    }

    // Explicitly treat parsed elements as unknown, not any.
    const items: unknown[] = parsed;

    for (const item of items) {
      if (
        typeof item === 'object' &&
        item !== null &&
        'entity' in item
      ) {
        const entity = item.entity;

        if (
          typeof entity === 'string' &&
          entity.trim().length > 0
        ) {
          names.add(entity.trim());
        }
      }
    }
  } catch {
    // Older or malformed rows still expose the primary entity.
  }

  return [...names];
}


export interface CollisionWithIssuesRow extends CollisionRow {
  issue_a_key: string;
  issue_a_project: string;
  issue_a_summary: string;
  issue_a_hash: string;
  issue_a_open: number | boolean;
  issue_b_key: string;
  issue_b_project: string;
  issue_b_summary: string;
  issue_b_hash: string;
  issue_b_open: number | boolean;
}

export interface ScanJobRow {
  id: string;
  project_key: string;
  status: 'running' | 'completed' | 'failed';
  total_issues: number;
  processed_issues: number;
  updated_at: number;
}

export interface FeedbackRow {
  id: string;
  collision_id: string;
  choice: string;
  reason: string;
  created_at: number;
}

export interface DismissedCollisionRow extends CollisionWithIssuesRow {
  dismiss_reason: string;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  enabledProjects: [],
  linkTypes: {
    dependency: 'Blocks',
    duplicate: 'Duplicate',
    related: 'Relates',
  },
  dailyTokenBudget: 100_000,
};

export class FaultlineRepository {
  private readonly db: SqlExecutor;

  constructor(db: SqlExecutor = sql) {
    this.db = db;
  }

  async getIssueState(issueId: string): Promise<IssueStateRow | null> {
    const res = await this.db
      .prepare<IssueStateRow>(
        `SELECT issue_id, issue_key, project_key, summary, description_text, content_hash, footprint_version, analysis_status, is_open, updated_at
         FROM issue_state
         WHERE issue_id = ?`,
      )
      .bindParams(Number(issueId))
      .execute();
    return res.rows[0] ?? null;
  }

  async getIssueStateByKey(issueKey: string): Promise<IssueStateRow | null> {
    const res = await this.db
      .prepare<IssueStateRow>(
        `SELECT issue_id, issue_key, project_key, summary, description_text, content_hash, footprint_version, analysis_status, is_open, updated_at
         FROM issue_state
         WHERE issue_key = ?
         LIMIT 1`,
      )
      .bindParams(issueKey.trim().toUpperCase())
      .execute();
    return res.rows[0] ?? null;
  }

  async updateIssueOpenState(
    issueId: string,
    isOpen: boolean,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE issue_state SET is_open = ?, updated_at = ? WHERE issue_id = ?`,
      )
      .bindParams(isOpen ? 1 : 0, nowMs, Number(issueId))
      .execute();
  }

  async updateIssueStatus(
    issueId: string,
    analysisStatus: string,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE issue_state SET analysis_status = ?, updated_at = ? WHERE issue_id = ?`,
      )
      .bindParams(analysisStatus, nowMs, Number(issueId))
      .execute();
  }

  async recordAnalysisFailure(params: {
    issueId: string;
    issueKey: string;
    projectKey: string;
    summary: string;
    descriptionText: string;
    analysisStatus: 'error' | 'budget_exceeded';
    nowMs?: number;
  }): Promise<void> {
    const nowMs = params.nowMs ?? Date.now();
    await this.db
      .prepare(
        `INSERT INTO issue_state (issue_id, issue_key, project_key, summary, description_text, content_hash, footprint_version, analysis_status, is_open, updated_at)
         VALUES (?, ?, ?, ?, ?, '', 0, ?, 1, ?)
         ON DUPLICATE KEY UPDATE
           analysis_status = VALUES(analysis_status),
           updated_at = VALUES(updated_at)`,
      )
      .bindParams(
        Number(params.issueId),
        params.issueKey,
        params.projectKey,
        params.summary,
        params.descriptionText,
        params.analysisStatus,
        nowMs,
      )
      .execute();
  }

  async saveFootprintVersioned(params: {
    issueId: string;
    issueKey: string;
    projectKey: string;
    summary: string;
    descriptionText: string;
    contentHash: string;
    isOpen: boolean;
    analysisStatus: string;
    entries: readonly FootprintEntry[];
    nowMs?: number;
  }): Promise<number> {
    const nowMs = params.nowMs ?? Date.now();
    const existing = await this.getIssueState(params.issueId);
    const nextVersion = (existing?.footprint_version ?? 0) + 1;
    const numericId = Number(params.issueId);

    // Insert all rows for nextVersion BEFORE updating issue_state.footprint_version.
    for (const entry of params.entries) {
      await this.db
        .prepare(
          `INSERT INTO footprint (id, issue_id, version, entity_key, entity_type, operation, assumption, quote)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bindParams(
          randomUUID(),
          numericId,
          nextVersion,
          entry.entity,
          entry.entityType,
          entry.operation,
          entry.assumption,
          entry.quote,
        )
        .execute();
    }

    await this.db
      .prepare(
        `INSERT INTO issue_state (issue_id, issue_key, project_key, summary, description_text, content_hash, footprint_version, analysis_status, is_open, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           issue_key = VALUES(issue_key),
           project_key = VALUES(project_key),
           summary = VALUES(summary),
           description_text = VALUES(description_text),
           content_hash = VALUES(content_hash),
           footprint_version = VALUES(footprint_version),
           analysis_status = VALUES(analysis_status),
           is_open = VALUES(is_open),
           updated_at = VALUES(updated_at)`,
      )
      .bindParams(
        numericId,
        params.issueKey,
        params.projectKey,
        params.summary,
        params.descriptionText,
        params.contentHash,
        nextVersion,
        params.analysisStatus,
        params.isOpen ? 1 : 0,
        nowMs,
      )
      .execute();

    // Clean up older footprint versions now that readers point to nextVersion.
    await this.db
      .prepare(`DELETE FROM footprint WHERE issue_id = ? AND version < ?`)
      .bindParams(numericId, nextVersion)
      .execute();

    return nextVersion;
  }

  async getCurrentFootprints(issueId: string): Promise<FootprintRow[]> {
    const res = await this.db
      .prepare<FootprintRow>(
        `SELECT f.id, f.issue_id, f.version, f.entity_key, f.entity_type, f.operation, f.assumption, f.quote
         FROM footprint f
         INNER JOIN issue_state s ON s.issue_id = f.issue_id AND s.footprint_version = f.version
         WHERE f.issue_id = ?`,
      )
      .bindParams(Number(issueId))
      .execute();
    return res.rows;
  }

  async findCandidateFootprints(params: {
    excludeIssueId: string;
    entityKeys: readonly string[];
    enabledProjects: readonly string[];
  }): Promise<CandidateFootprintRow[]> {
    if (params.entityKeys.length === 0 || params.enabledProjects.length === 0) {
      return [];
    }
    const entityPlaceholders = params.entityKeys.map(() => '?').join(', ');
    const projectPlaceholders = params.enabledProjects.map(() => '?').join(', ');

    const res = await this.db
      .prepare<CandidateFootprintRow>(
        `SELECT f.id, f.issue_id, f.version, f.entity_key, f.entity_type, f.operation, f.assumption, f.quote,
                s.issue_key, s.project_key, s.summary, s.description_text, s.content_hash
         FROM footprint f
         INNER JOIN issue_state s ON s.issue_id = f.issue_id AND s.footprint_version = f.version
         WHERE f.issue_id <> ?
           AND s.is_open = 1
           AND f.entity_key IN (${entityPlaceholders})
           AND s.project_key IN (${projectPlaceholders})`,
      )
      .bindParams(
        Number(params.excludeIssueId),
        ...params.entityKeys,
        ...params.enabledProjects,
      )
      .execute();
    return res.rows;
  }

  async listKnownEntities(limit = 100): Promise<string[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const res = await this.db
      .prepare<{ entity_key: string }>(
        `SELECT DISTINCT f.entity_key
         FROM footprint f
         INNER JOIN issue_state s ON s.issue_id = f.issue_id AND s.footprint_version = f.version
         WHERE s.is_open = 1
         LIMIT ${safeLimit}`,
      )
      .bindParams()
      .execute();
    return res.rows.map((r) => r.entity_key);
  }

  async getAliases(): Promise<Record<string, string>> {
    const res = await this.db
      .prepare<{ alias_name: string; canonical_name: string }>(
        `SELECT alias_name, canonical_name FROM entity_alias`,
      )
      .bindParams()
      .execute();
    const map: Record<string, string> = {};
    for (const row of res.rows) {
      map[row.alias_name] = row.canonical_name;
    }
    return map;
  }

  async getCollisionForPair(
    issueId1: string,
    issueId2: string,
  ): Promise<CollisionRow | null> {
    const pair = canonicalPair(issueId1, issueId2);
    const res = await this.db
      .prepare<CollisionRow>(
        `SELECT id, issue_a, issue_b, entity_key, verdict, direction, suggested_order, reason, confidence, quote_a, quote_b, shared_entities_json, hash_a, hash_b, state, updated_at
         FROM collision
         WHERE issue_a = ? AND issue_b = ?`,
      )
      .bindParams(Number(pair.issueA), Number(pair.issueB))
      .execute();
    return res.rows[0] ?? null;
  }

  async upsertCollision(params: {
    issueA: string;
    issueB: string;
    entityKey: string;
    verdict: CollisionVerdict;
    direction: CollisionDirection;
    suggestedOrder: string;
    reason: string;
    confidence: ConfidenceLevel;
    quoteA: string;
    quoteB: string;
    sharedEntities: readonly SharedEntityMatch[];
    hashA: string;
    hashB: string;
    state: CollisionState;
    nowMs?: number;
  }): Promise<void> {
    const pair = canonicalPair(params.issueA, params.issueB);
    if (pair.swapped) {
      throw new Error('upsertCollision expects canonical order (issueA < issueB)');
    }
    const nowMs = params.nowMs ?? Date.now();
    await this.db
      .prepare(
        `INSERT INTO collision (id, issue_a, issue_b, entity_key, verdict, direction, suggested_order, reason, confidence, quote_a, quote_b, shared_entities_json, hash_a, hash_b, state, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           entity_key = VALUES(entity_key),
           verdict = VALUES(verdict),
           direction = VALUES(direction),
           suggested_order = VALUES(suggested_order),
           reason = VALUES(reason),
           confidence = VALUES(confidence),
           quote_a = VALUES(quote_a),
           quote_b = VALUES(quote_b),
           shared_entities_json = VALUES(shared_entities_json),
           hash_a = VALUES(hash_a),
           hash_b = VALUES(hash_b),
           state = VALUES(state),
           updated_at = VALUES(updated_at)`,
      )
      .bindParams(
        randomUUID(),
        Number(pair.issueA),
        Number(pair.issueB),
        params.entityKey,
        params.verdict,
        params.direction,
        params.suggestedOrder,
        params.reason,
        params.confidence,
        params.quoteA,
        params.quoteB,
        JSON.stringify(params.sharedEntities),
        params.hashA,
        params.hashB,
        params.state,
        nowMs,
      )
      .execute();
  }

  async markCollisionsStaleForIssue(
    issueId: string,
    nowMs = Date.now(),
  ): Promise<void> {
    const numId = Number(issueId);
    await this.db
      .prepare(
        `UPDATE collision
         SET state = 'stale', updated_at = ?
         WHERE (issue_a = ? OR issue_b = ?) AND state = 'active'`,
      )
      .bindParams(nowMs, numId, numId)
      .execute();
  }

  async deleteIssueData(issueId: string): Promise<void> {
    const numId = Number(issueId);
    const collisions = await this.db
      .prepare<{ id: string }>(
        `SELECT id FROM collision WHERE issue_a = ? OR issue_b = ?`,
      )
      .bindParams(numId, numId)
      .execute();

    for (const row of collisions.rows) {
      await this.db
        .prepare(`DELETE FROM feedback WHERE collision_id = ?`)
        .bindParams(row.id)
        .execute();
    }

    await this.db
      .prepare(`DELETE FROM collision WHERE issue_a = ? OR issue_b = ?`)
      .bindParams(numId, numId)
      .execute();

    await this.db
      .prepare(`DELETE FROM footprint WHERE issue_id = ?`)
      .bindParams(numId)
      .execute();

    await this.db
      .prepare(`DELETE FROM issue_state WHERE issue_id = ?`)
      .bindParams(numId)
      .execute();
  }

  async getDailyUsage(usageDate: string): Promise<UsageDailyRow | null> {
    const res = await this.db
      .prepare<UsageDailyRow>(
        `SELECT usage_date, input_tokens, output_tokens, calls_count
         FROM usage_daily
         WHERE usage_date = ?`,
      )
      .bindParams(usageDate)
      .execute();
    return res.rows[0] ?? null;
  }

  async addDailyUsage(usageDate: string, usage: TokenUsage): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO usage_daily (usage_date, input_tokens, output_tokens, calls_count)
         VALUES (?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           input_tokens = input_tokens + VALUES(input_tokens),
           output_tokens = output_tokens + VALUES(output_tokens),
           calls_count = calls_count + 1`,
      )
      .bindParams(usageDate, usage.inputTokens, usage.outputTokens)
      .execute();
  }

  async getSettings(): Promise<AppSettings> {
    const res = await this.db
      .prepare<{ setting_key: string; setting_value: string }>(
        `SELECT setting_key, setting_value FROM settings`,
      )
      .bindParams()
      .execute();

    let enabledProjects: readonly string[] = DEFAULT_APP_SETTINGS.enabledProjects;
    let linkTypes: LinkTypeMapping = DEFAULT_APP_SETTINGS.linkTypes;
    let dailyTokenBudget = DEFAULT_APP_SETTINGS.dailyTokenBudget;

    for (const row of res.rows) {
      if (row.setting_key === 'enabled_projects') {
        try {
          const parsed = JSON.parse(row.setting_value) as unknown;
          if (Array.isArray(parsed)) {
            enabledProjects = parsed
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim().toUpperCase())
              .filter((v) => v.length > 0);
          }
        } catch {
          // Ignore malformed setting value and keep default.
        }
      } else if (row.setting_key === 'link_types') {
        try {
          const parsed = JSON.parse(row.setting_value) as Partial<LinkTypeMapping>;
          linkTypes = {
            dependency:
              typeof parsed.dependency === 'string' && parsed.dependency.trim()
                ? parsed.dependency.trim()
                : DEFAULT_APP_SETTINGS.linkTypes.dependency,
            duplicate:
              typeof parsed.duplicate === 'string' && parsed.duplicate.trim()
                ? parsed.duplicate.trim()
                : DEFAULT_APP_SETTINGS.linkTypes.duplicate,
            related:
              typeof parsed.related === 'string' && parsed.related.trim()
                ? parsed.related.trim()
                : DEFAULT_APP_SETTINGS.linkTypes.related,
          };
        } catch {
          // Keep default link types.
        }
      } else if (row.setting_key === 'daily_token_budget') {
        const num = Number(row.setting_value);
        if (Number.isFinite(num) && num > 0) {
          dailyTokenBudget = Math.floor(num);
        }
      }
    }

    return { enabledProjects, linkTypes, dailyTokenBudget };
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    const pairs: Array<[string, string]> = [
      ['enabled_projects', JSON.stringify(settings.enabledProjects)],
      ['link_types', JSON.stringify(settings.linkTypes)],
      ['daily_token_budget', String(settings.dailyTokenBudget)],
    ];
    for (const [key, value] of pairs) {
      await this.db
        .prepare(
          `INSERT INTO settings (setting_key, setting_value)
           VALUES (?, ?)
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        )
        .bindParams(key, value)
        .execute();
    }
  }

  async getCollisionById(
    collisionId: string,
  ): Promise<CollisionWithIssuesRow | null> {
    const res = await this.db
      .prepare<CollisionWithIssuesRow>(
        `SELECT c.id, c.issue_a, c.issue_b, c.entity_key, c.verdict, c.direction,
                c.suggested_order, c.reason, c.confidence, c.quote_a, c.quote_b, c.shared_entities_json,
                c.hash_a, c.hash_b, c.state, c.updated_at,
                a.issue_key AS issue_a_key, a.project_key AS issue_a_project,
                a.summary AS issue_a_summary, a.content_hash AS issue_a_hash, a.is_open AS issue_a_open,
                b.issue_key AS issue_b_key, b.project_key AS issue_b_project,
                b.summary AS issue_b_summary, b.content_hash AS issue_b_hash, b.is_open AS issue_b_open
         FROM collision c
         INNER JOIN issue_state a ON a.issue_id = c.issue_a
         INNER JOIN issue_state b ON b.issue_id = c.issue_b
         WHERE c.id = ?`,
      )
      .bindParams(collisionId)
      .execute();
    return res.rows[0] ?? null;
  }

  async listCollisionsForIssue(
    issueId: string,
  ): Promise<CollisionWithIssuesRow[]> {
    const numId = Number(issueId);
    const res = await this.db
      .prepare<CollisionWithIssuesRow>(
        `SELECT c.id, c.issue_a, c.issue_b, c.entity_key, c.verdict, c.direction,
                c.suggested_order, c.reason, c.confidence, c.quote_a, c.quote_b, c.shared_entities_json,
                c.hash_a, c.hash_b, c.state, c.updated_at,
                a.issue_key AS issue_a_key, a.project_key AS issue_a_project,
                a.summary AS issue_a_summary, a.content_hash AS issue_a_hash, a.is_open AS issue_a_open,
                b.issue_key AS issue_b_key, b.project_key AS issue_b_project,
                b.summary AS issue_b_summary, b.content_hash AS issue_b_hash, b.is_open AS issue_b_open
         FROM collision c
         INNER JOIN issue_state a ON a.issue_id = c.issue_a
         INNER JOIN issue_state b ON b.issue_id = c.issue_b
         WHERE (c.issue_a = ? OR c.issue_b = ?)
           AND c.state = 'active'
           AND a.is_open = 1
           AND b.is_open = 1
         ORDER BY c.updated_at DESC`,
      )
      .bindParams(numId, numId)
      .execute();
    return res.rows;
  }

  async listCollisionsForProject(
    projectKey: string,
  ): Promise<CollisionWithIssuesRow[]> {
    const res = await this.db
      .prepare<CollisionWithIssuesRow>(
        `SELECT c.id, c.issue_a, c.issue_b, c.entity_key, c.verdict, c.direction,
                c.suggested_order, c.reason, c.confidence, c.quote_a, c.quote_b, c.shared_entities_json,
                c.hash_a, c.hash_b, c.state, c.updated_at,
                a.issue_key AS issue_a_key, a.project_key AS issue_a_project,
                a.summary AS issue_a_summary, a.content_hash AS issue_a_hash, a.is_open AS issue_a_open,
                b.issue_key AS issue_b_key, b.project_key AS issue_b_project,
                b.summary AS issue_b_summary, b.content_hash AS issue_b_hash, b.is_open AS issue_b_open
         FROM collision c
         INNER JOIN issue_state a ON a.issue_id = c.issue_a
         INNER JOIN issue_state b ON b.issue_id = c.issue_b
         WHERE (a.project_key = ? OR b.project_key = ?)
           AND c.state = 'active'
           AND a.is_open = 1
           AND b.is_open = 1
         ORDER BY c.updated_at DESC`,
      )
      .bindParams(projectKey, projectKey)
      .execute();
    return res.rows;
  }

  async dismissCollision(
    collisionId: string,
    reason: string,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.db
      .prepare(`UPDATE collision SET state = 'dismissed', updated_at = ? WHERE id = ?`)
      .bindParams(nowMs, collisionId)
      .execute();
    await this.recordFeedback(collisionId, 'dismissed', reason, nowMs);
  }

  async recordFeedback(
    collisionId: string,
    choice: 'linked' | 'noted' | 'dismissed',
    reason: string,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO feedback (id, collision_id, choice, reason, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bindParams(randomUUID(), collisionId, choice, reason, nowMs)
      .execute();
  }

  async listFeedbackForCollisions(
    collisionIds: readonly string[],
  ): Promise<Map<string, { linkedType: string | null; notePosted: boolean }>> {
    const out = new Map<string, { linkedType: string | null; notePosted: boolean }>();
    if (collisionIds.length === 0) {
      return out;
    }
    const placeholders = collisionIds.map(() => '?').join(', ');
    const res = await this.db
      .prepare<FeedbackRow>(
        `SELECT id, collision_id, choice, reason, created_at
         FROM feedback
         WHERE collision_id IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .bindParams(...collisionIds)
      .execute();

    for (const row of res.rows) {
      const current = out.get(row.collision_id) ?? {
        linkedType: null,
        notePosted: false,
      };
      if (row.choice === 'linked') {
        current.linkedType = row.reason;
      } else if (row.choice === 'noted') {
        current.notePosted = true;
      }
      out.set(row.collision_id, current);
    }
    return out;
  }

  async listDismissedCollisionsForProject(
    projectKey: string,
  ): Promise<DismissedCollisionRow[]> {
    const res = await this.db
      .prepare<CollisionWithIssuesRow>(
        `SELECT c.id, c.issue_a, c.issue_b, c.entity_key, c.verdict, c.direction,
                c.suggested_order, c.reason, c.confidence, c.quote_a, c.quote_b,
                c.hash_a, c.hash_b, c.state, c.updated_at,
                a.issue_key AS issue_a_key, a.project_key AS issue_a_project,
                a.summary AS issue_a_summary, a.content_hash AS issue_a_hash, a.is_open AS issue_a_open,
                b.issue_key AS issue_b_key, b.project_key AS issue_b_project,
                b.summary AS issue_b_summary, b.content_hash AS issue_b_hash, b.is_open AS issue_b_open
         FROM collision c
         INNER JOIN issue_state a ON a.issue_id = c.issue_a
         INNER JOIN issue_state b ON b.issue_id = c.issue_b
         WHERE (a.project_key = ? OR b.project_key = ?)
           AND c.state = 'dismissed'
         ORDER BY c.updated_at DESC`,
      )
      .bindParams(projectKey, projectKey)
      .execute();

    if (res.rows.length === 0) {
      return [];
    }
    const ids = res.rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(', ');
    const fbRes = await this.db
      .prepare<FeedbackRow>(
        `SELECT id, collision_id, choice, reason, created_at
         FROM feedback
         WHERE collision_id IN (${placeholders}) AND choice = 'dismissed'
         ORDER BY created_at DESC`,
      )
      .bindParams(...ids)
      .execute();

    const reasonByCol = new Map<string, string>();
    for (const fb of fbRes.rows) {
      if (!reasonByCol.has(fb.collision_id)) {
        reasonByCol.set(fb.collision_id, fb.reason);
      }
    }

    return res.rows.map((row) => ({
      ...row,
      dismiss_reason: reasonByCol.get(row.id) ?? '',
    }));
  }

  async getRunningScanJob(maxAgeMs = 5 * 60 * 1000): Promise<ScanJobRow | null> {
    const res = await this.db
      .prepare<ScanJobRow>(
        `SELECT id, project_key, status, total_issues, processed_issues, updated_at
         FROM scan_job
         WHERE status = 'running'
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .bindParams()
      .execute();
    const row = res.rows[0] ?? null;
    if (!row) {
      return null;
    }
    if (Date.now() - Number(row.updated_at) > maxAgeMs) {
      await this.updateScanJob({
        id: row.id,
        status: 'failed',
        totalIssues: row.total_issues,
        processedIssues: row.processed_issues,
      });
      return null;
    }
    return row;
  }

  async getLatestScanJob(): Promise<ScanJobRow | null> {
    const res = await this.db
      .prepare<ScanJobRow>(
        `SELECT id, project_key, status, total_issues, processed_issues, updated_at
         FROM scan_job
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .bindParams()
      .execute();
    return res.rows[0] ?? null;
  }

  async createScanJob(
    id: string,
    projectKey: string,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO scan_job (id, project_key, status, total_issues, processed_issues, updated_at)
         VALUES (?, ?, 'running', 0, 0, ?)`,
      )
      .bindParams(id, projectKey, nowMs)
      .execute();
  }

  async updateScanJob(params: {
    id: string;
    status: 'running' | 'completed' | 'failed';
    totalIssues: number;
    processedIssues: number;
    nowMs?: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE scan_job
         SET status = ?, total_issues = ?, processed_issues = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bindParams(
        params.status,
        params.totalIssues,
        params.processedIssues,
        params.nowMs ?? Date.now(),
        params.id,
      )
      .execute();
  }
}
