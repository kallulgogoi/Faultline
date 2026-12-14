import { describe, expect, it } from 'vitest';
import type { Result } from '@forge/sql';
import {
  scoutCheckIssue,
  scoutDraftNote,
  scoutGetCollisions,
  scoutGetFootprint,
  scoutPlanLanes,
} from '../src/actions/rovo-scout-actions';
import { FaultlineRepository, type SqlExecutor } from '../src/db/faultline-repository';
import { type JiraRequester } from '../src/jira/jira-permission-guard';

function makeScoutRepo(): FaultlineRepository {
  const db: SqlExecutor = {
    prepare<T>(query: string) {
      return {
        bindParams() {
          return {
            execute() {
              if (query.includes('WHERE issue_key = ?')) {
                return Promise.resolve({
                  rows: [
                    {
                      issue_id: 10017,
                      issue_key: 'MOB-17',
                      project_key: 'MOB',
                      summary: 'Gold badge',
                      description_text: 'desc',
                      content_hash: 'h1',
                      footprint_version: 1,
                      analysis_status: 'analyzed',
                      is_open: 1,
                      updated_at: 1,
                    },
                  ],
                } as Result<T>);
              }
              if (query.includes('FROM collision c')) {
                return Promise.resolve({
                  rows: [
                    {
                      id: 'col-1',
                      issue_a: 10017,
                      issue_b: 10041,
                      entity_key: 'customer.tier',
                      verdict: 'conflict',
                      direction: 'b_before_a',
                      suggested_order: 'PAY-41 first',
                      reason: 'PAY-41 removes tier',
                      confidence: 'high',
                      quote_a: 'qA',
                      quote_b: 'qB',
                      hash_a: 'h1',
                      hash_b: 'h2',
                      state: 'active',
                      updated_at: 1,
                      issue_a_key: 'MOB-17',
                      issue_a_project: 'MOB',
                      issue_a_summary: 'Gold badge',
                      issue_a_hash: 'h1',
                      issue_a_open: 1,
                      issue_b_key: 'PAY-41',
                      issue_b_project: 'PAY',
                      issue_b_summary: 'Move API',
                      issue_b_hash: 'h2',
                      issue_b_open: 1,
                    },
                  ],
                } as Result<T>);
              }
              if (query.includes('FROM footprint f')) {
                return Promise.resolve({
                  rows: [
                    {
                      id: 'f-1',
                      issue_id: 10017,
                      version: 1,
                      entity_key: 'customer.tier',
                      entity_type: 'api',
                      operation: 'depend_on',
                      assumption: 'tier exists',
                      quote: 'qA',
                    },
                  ],
                } as Result<T>);
              }
              return Promise.resolve({ rows: [] as T[] } as Result<T>);
            },
          };
        },
      };
    },
  };
  return new FaultlineRepository(db);
}

describe('Scout Rovo actions and permissions', () => {
  it('hides collisions when user cannot see the other ticket', async () => {
    const repo = makeScoutRepo();
    const onlyMobVisible: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ issues: [{ id: '10017' }] }),
      });

    const res = (await scoutGetCollisions(
      { issueKey: 'MOB-17' },
      { repo, requestAsUser: onlyMobVisible },
    )) as { collisions: unknown[] };
    expect(res.collisions).toEqual([]);
  });

  it('returns footprint, collisions, lanes, draft note, and queues check when permitted', async () => {
    const repo = makeScoutRepo();
    const allowAll: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            issues: [{ id: '10017' }, { id: '10041' }],
            permissions: {
              ADD_COMMENTS: { havePermission: true },
              EDIT_ISSUES: { havePermission: true },
            },
          }),
      });

    const cols = (await scoutGetCollisions(
      { issueKey: 'MOB-17' },
      { repo, requestAsUser: allowAll },
    )) as { collisions: Array<{ otherTicket: string }> };
    expect(cols.collisions[0]?.otherTicket).toBe('PAY-41');

    const fp = (await scoutGetFootprint(
      { issueKey: 'MOB-17' },
      { repo, requestAsUser: allowAll },
    )) as { entries: Array<{ entity: string }> };
    expect(fp.entries[0]?.entity).toBe('customer.tier');

    const lanes = (await scoutPlanLanes(
      { issueKeys: 'MOB-17, PAY-41' },
      { repo, requestAsUser: allowAll },
    )) as { steps: Array<{ tickets: string[] }> };
    expect(lanes.steps.length).toBeGreaterThan(0);

    const draft = (await scoutDraftNote(
      { collisionId: 'col-1' },
      { repo, requestAsUser: allowAll },
    )) as { ok: boolean; data?: { draft: string } };
    expect(draft.ok).toBe(true);
    expect(draft.data?.draft).not.toContain('qA');

    const queued: unknown[] = [];
    const check = (await scoutCheckIssue(
      { issueKey: 'MOB-17' },
      {
        repo,
        requestAsUser: allowAll,
        pushJobs: (jobs) => {
          queued.push(...jobs);
          return Promise.resolve();
        },
      },
    )) as { ok: boolean };
    expect(check.ok).toBe(true);
    expect(queued).toHaveLength(1);
  });
});
