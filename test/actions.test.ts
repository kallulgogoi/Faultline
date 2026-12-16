import { describe, expect, it } from 'vitest';
import type { Result } from '@forge/sql';
import {
  type CollisionWithIssuesRow,
  FaultlineRepository,
  type SqlExecutor,
} from '../src/db/faultline-repository';
import {
  dismissCollisionAction,
  linkCollisionIssues,
  postCollisionNote,
  previewCollisionNote,
} from '../src/jira/jira-link-note-dismiss';
import { type JiraRequester } from '../src/jira/jira-permission-guard';

function makeCollisionRow(
  overrides: Partial<CollisionWithIssuesRow> = {},
): CollisionWithIssuesRow {
  return {
    id: 'col-1',
    issue_a: 10017,
    issue_b: 10041,
    entity_key: 'customer.tier',
    verdict: 'ordering_dependency',
    direction: 'a_before_b',
    suggested_order: 'MOB-17 first, then PAY-41',
    reason: 'PAY-41 removes tier that MOB-17 reads',
    confidence: 'high',
    quote_a: "when the customer's tier is `gold`",
    quote_b: 'Replace the `tier` string',
    hash_a: 'hash-a',
    hash_b: 'hash-b',
    state: 'active',
    updated_at: 1,
    issue_a_key: 'MOB-17',
    issue_a_project: 'MOB',
    issue_a_summary: 'Gold badge',
    issue_a_hash: 'hash-a',
    issue_a_open: 1,
    issue_b_key: 'PAY-41',
    issue_b_project: 'PAY',
    issue_b_summary: 'Move API',
    issue_b_hash: 'hash-b',
    issue_b_open: 1,
    ...overrides,
  };
}

function makeRepo(row: CollisionWithIssuesRow | null): {
  repo: FaultlineRepository;
  queries: string[];
} {
  const queries: string[] = [];
  const db: SqlExecutor = {
    prepare<T>(query: string) {
      return {
        bindParams(..._args: unknown[]) {
          return {
            execute() {
              queries.push(query);
              if (query.includes('FROM collision c')) {
                return Promise.resolve({
                  rows: row ? [row] : [],
                } as Result<T>);
              }
              return Promise.resolve({ rows: [] as T[] } as Result<T>);
            },
          };
        },
      };
    },
  };
  return { repo: new FaultlineRepository(db), queries };
}

describe('Jira actions: link, dismiss, note preview & post', () => {
  it('handles double click / existing link idempotently', async () => {
    const { repo } = makeRepo(makeCollisionRow());
    const req: JiraRequester = (url) => {
      const s = url.value;
      if (s.includes('/search/jql')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ issues: [{ id: '10017' }, { id: '10041' }] }),
        });
      }
      if (s.includes('/mypermissions')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ permissions: { LINK_ISSUES: { havePermission: true } } }),
        });
      }
      if (s.includes('fields=issuelinks')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              fields: {
                issuelinks: [
                  { type: { name: 'Blocks' }, outwardIssue: { key: 'PAY-41' } },
                ],
              },
            }),
        });
      }
      throw new Error(`Unexpected call: ${s}`);
    };

    const res = await linkCollisionIssues({
      repo,
      collisionId: 'col-1',
      linkTypeName: 'Blocks',
      requestAsUser: req,
    });
    expect(res.ok).toBe(true);
    expect(res.alreadyLinked).toBe(true);
  });

  it('does not create directional links for conflicts or use dependency links for duplicate work', async () => {
    const conflictRepo = makeRepo(makeCollisionRow({ verdict: 'conflict', direction: 'none' }));
    const allowVisibilityOnly: JiraRequester = (url) => {
      if (url.value.includes('/search/jql')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ issues: [{ id: '10017' }, { id: '10041' }] }),
        });
      }
      throw new Error('A conflict must not reach Jira link creation or permission checks.');
    };
    const conflictResult = await linkCollisionIssues({
      repo: conflictRepo.repo,
      collisionId: 'col-1',
      linkTypeName: 'Blocks',
      requestAsUser: allowVisibilityOnly,
    });
    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.message).toContain('safe Jira link direction');

    const duplicateRepo = makeRepo(makeCollisionRow({ verdict: 'duplicate_work', direction: 'none' }));
    const duplicateResult = await linkCollisionIssues({
      repo: duplicateRepo.repo,
      collisionId: 'col-1',
      linkTypeName: 'Blocks',
      requestAsUser: allowVisibilityOnly,
    });
    expect(duplicateResult.ok).toBe(false);
    expect(duplicateResult.message).toContain('configured duplicate link type');
  });

  it('blocks link and note when permission is missing or ticket changed', async () => {
    const { repo } = makeRepo(makeCollisionRow());
    const noLinkPerm: JiraRequester = (url) => {
      const s = url.value;
      if (s.includes('/search/jql')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ issues: [{ id: '10017' }, { id: '10041' }] }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ permissions: { LINK_ISSUES: { havePermission: false } } }),
      });
    };

    const denied = await linkCollisionIssues({
      repo,
      collisionId: 'col-1',
      linkTypeName: 'Blocks',
      requestAsUser: noLinkPerm,
    });
    expect(denied.ok).toBe(false);

    const changedRepo = makeRepo(makeCollisionRow({ issue_b_hash: 'different' }));
    const allowAll: JiraRequester = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            issues: [{ id: '10017' }, { id: '10041' }],
            permissions: { ADD_COMMENTS: { havePermission: true } },
          }),
      });
    const stalePost = await postCollisionNote({
      repo: changedRepo.repo,
      collisionId: 'col-1',
      noteText: 'Coordinating work',
      requestAsUser: allowAll,
    });
    expect(stalePost.ok).toBe(false);
    expect(stalePost.message).toContain('changed');
  });

  it('omits quotes from default note preview and reports partial comment failure', async () => {
    const row = makeCollisionRow();
    const { repo } = makeRepo(row);
    const req: JiraRequester = (url) => {
      const s = url.value;
      if (s.includes('/search/jql')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ issues: [{ id: '10017' }, { id: '10041' }] }),
        });
      }
      if (s.includes('/mypermissions')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              permissions: {
                ADD_COMMENTS: { havePermission: true },
                EDIT_ISSUES: { havePermission: true },
              },
            }),
        });
      }
      if (s.includes('/issue/MOB-17/comment')) {
        return Promise.resolve({ ok: true, status: 201, json: () => Promise.resolve({}) });
      }
      return Promise.resolve({ ok: false, status: 403, json: () => Promise.resolve({}) });
    };

    const preview = await previewCollisionNote({
      repo,
      collisionId: 'col-1',
      currentIssueId: '10017',
      requestAsUser: req,
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.draft).not.toContain(row.quote_a);
      expect(preview.data.draft).not.toContain(row.quote_b);
    }

    const partial = await postCollisionNote({
      repo,
      collisionId: 'col-1',
      noteText: 'Coordinating work',
      requestAsUser: req,
    });
    expect(partial.ok).toBe(false);
    expect(partial.partialFailure).toBe(true);
    expect(partial.postedTo).toEqual(['MOB-17']);
    expect(partial.failedOn).toEqual(['PAY-41']);

    const dismissed = await dismissCollisionAction({
      repo,
      collisionId: 'col-1',
      currentIssueId: '10017',
      reason: 'Handled out of band',
      requestAsUser: req,
    });
    expect(dismissed.ok).toBe(true);
  });
});
