import { describe, expect, it } from 'vitest';
import type { Result } from '@forge/sql';
import {
  MIGRATIONS,
  type MigrationRunnerLike,
  resetMigrationsCacheForTest,
  runMigrations,
} from '../src/db/sql-migrations';
import { FaultlineRepository, type SqlExecutor } from '../src/db/faultline-repository';

interface RecordedQuery {
  query: string;
  params: unknown[];
}

function createFakeSqlExecutor(
  responder?: (query: string, params: unknown[]) => unknown[],
): { db: SqlExecutor; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const db: SqlExecutor = {
    prepare<T>(query: string) {
      return {
        bindParams(...args: unknown[]) {
          return {
            execute() {
              queries.push({ query, params: args });
              const rows = (responder ? responder(query, args) : []) as T[];
              return Promise.resolve({ rows } as Result<T>);
            },
          };
        },
      };
    },
  };
  return { db, queries };
}

describe('migrations', () => {
  it('enqueues all chapter 15 tables and indexes and is repeatable', async () => {
    resetMigrationsCacheForTest();
    const enqueued: string[] = [];
    const runner: MigrationRunnerLike = {
      enqueue(name: string, _statement: string) {
        enqueued.push(name);
        return runner;
      },
      run() {
        return Promise.resolve(enqueued);
      },
    };

    const first = await runMigrations(runner);
    const second = await runMigrations(runner);

    expect(first).toHaveLength(MIGRATIONS.length);
    expect(second).toEqual([]);
    for (const step of MIGRATIONS) {
      expect(step.statement.toUpperCase()).not.toContain('FOREIGN KEY');
      expect(step.statement.toUpperCase()).not.toContain('REFERENCES');
    }
    expect(MIGRATIONS.find((step) => step.name === 'v013_add_collision_shared_entities')?.statement)
      .toContain('shared_entities_json MEDIUMTEXT');
  });
});

describe('FaultlineRepository', () => {
  it('writes footprint rows with next version before updating issue_state and deletes old versions', async () => {
    const { db, queries } = createFakeSqlExecutor((q) => {
      if (q.includes('FROM issue_state')) {
        return [{ footprint_version: 2 }];
      }
      return [];
    });

    const repo = new FaultlineRepository(db);
    const version = await repo.saveFootprintVersioned({
      issueId: '10041',
      issueKey: 'PAY-41',
      projectKey: 'PAY',
      summary: 'Move API',
      descriptionText: 'Replace tier',
      contentHash: 'hash-1',
      isOpen: true,
      analysisStatus: 'analyzed',
      entries: [
        {
          entity: 'customer.tier',
          entityType: 'api',
          operation: 'remove',
          assumption: 'ok',
          quote: 'Replace tier',
        },
      ],
    });

    expect(version).toBe(3);
    expect(queries[1]?.query).toContain('INSERT INTO footprint');
    expect(queries[1]?.params[2]).toBe(3);
    expect(queries[2]?.query).toContain('INSERT INTO issue_state');
    expect(queries[2]?.params[6]).toBe(3);
    expect(queries[3]?.query).toContain('DELETE FROM footprint WHERE issue_id = ? AND version < ?');
    expect(queries[3]?.params).toEqual([10041, 3]);
  });

  it('deletes feedback, collision, footprint, and issue_state rows in code', async () => {
    const { db, queries } = createFakeSqlExecutor((q) => {
      if (q.startsWith('SELECT id FROM collision')) {
        return [{ id: 'col-1' }, { id: 'col-2' }];
      }
      return [];
    });

    const repo = new FaultlineRepository(db);
    await repo.deleteIssueData('10041');

    const executed = queries.map((q) => q.query.split('\n')[0]?.trim());
    expect(executed).toEqual([
      'SELECT id FROM collision WHERE issue_a = ? OR issue_b = ?',
      'DELETE FROM feedback WHERE collision_id = ?',
      'DELETE FROM feedback WHERE collision_id = ?',
      'DELETE FROM collision WHERE issue_a = ? OR issue_b = ?',
      'DELETE FROM footprint WHERE issue_id = ?',
      'DELETE FROM issue_state WHERE issue_id = ?',
    ]);
  });

  it('records an analysis failure without overwriting the last successful footprint hash', async () => {
    const { db, queries } = createFakeSqlExecutor();
    const repo = new FaultlineRepository(db);
    await repo.recordAnalysisFailure({
      issueId: '10041',
      issueKey: 'PAY-41',
      projectKey: 'PAY',
      summary: 'Move API',
      descriptionText: 'Replace tier',
      analysisStatus: 'budget_exceeded',
      nowMs: 1234,
    });

    const failureWrite = queries[0];
    expect(failureWrite?.query).toContain('INSERT INTO issue_state');
    expect(failureWrite?.query).toContain('ON DUPLICATE KEY UPDATE');
    expect(failureWrite?.query).not.toContain('content_hash = VALUES(content_hash)');
    expect(failureWrite?.params).toEqual([
      10041,
      'PAY-41',
      'PAY',
      'Move API',
      'Replace tier',
      'budget_exceeded',
      1234,
    ]);
  });

  it('persists every shared footprint relationship with the pair-level collision', async () => {
    const { db, queries } = createFakeSqlExecutor();
    const repo = new FaultlineRepository(db);
    const sharedEntities = [
      {
        entity: 'customer.tier',
        footprintA: {
          entity: 'customer.tier',
          entityType: 'api' as const,
          operation: 'depend_on' as const,
          assumption: 'The mobile client reads tier',
          quote: 'the customer tier',
        },
        footprintB: {
          entity: 'customer.tier',
          entityType: 'api' as const,
          operation: 'remove' as const,
          assumption: 'The API replaces tier',
          quote: 'remove the tier field',
        },
      },
      {
        entity: 'customer.plan_id',
        footprintA: {
          entity: 'customer.plan_id',
          entityType: 'api' as const,
          operation: 'depend_on' as const,
          assumption: 'The mobile client reads plan_id',
          quote: 'reads the numeric plan_id',
        },
        footprintB: {
          entity: 'customer.plan_id',
          entityType: 'api' as const,
          operation: 'add' as const,
          assumption: 'The API introduces plan_id',
          quote: 'add a numeric plan_id',
        },
      },
    ];

    await repo.upsertCollision({
      issueA: '10017',
      issueB: '10041',
      entityKey: 'customer.tier',
      verdict: 'ordering_dependency',
      direction: 'a_before_b',
      suggestedOrder: 'MOB-17 first, then PAY-41',
      reason: 'Migrate the consumer before removing the old field.',
      confidence: 'high',
      quoteA: 'the customer tier',
      quoteB: 'remove the tier field',
      sharedEntities,
      hashA: 'hash-mob',
      hashB: 'hash-pay',
      state: 'active',
    });

    const insert = queries.find((entry) => entry.query.includes('INSERT INTO collision'));
    expect(insert).toBeDefined();
    expect(insert?.query).toContain('shared_entities_json');
    expect(insert?.params[11]).toBe(JSON.stringify(sharedEntities));
  });

});
