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
});
