import { describe, expect, it } from 'vitest';
import type { Result } from '@forge/sql';
import { processScanPage, startBacklogScan } from '../src/consumers/backlog-scan-worker';
import { FaultlineRepository, type SqlExecutor } from '../src/db/faultline-repository';
import { type JiraRequester } from '../src/jira/jira-permission-guard';
import { loadSampleTickets, SAMPLE_TICKETS } from '../src/jira/sample-tickets-loader';

describe('backlog scan and sample tickets', () => {
  it('enforces single running scan and pages in small batches', async () => {
    const dbRunning: SqlExecutor = {
      prepare<T>(query: string) {
        return {
          bindParams() {
            return {
              execute() {
                if (query.includes("status = 'running'")) {
                  return Promise.resolve({
                    rows: [
                      {
                        id: 'scan-1',
                        project_key: 'PAY',
                        status: 'running',
                        total_issues: 10,
                        processed_issues: 5,
                        updated_at: Date.now(),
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
    const runningRepo = new FaultlineRepository(dbRunning);
    const blocked = await startBacklogScan({
      repo: runningRepo,
      projectKeys: ['PAY'],
    });
    expect(blocked.started).toBe(false);

    const updates: unknown[][] = [];
    const dbIdle: SqlExecutor = {
      prepare<T>(query: string) {
        return {
          bindParams(...args: unknown[]) {
            return {
              execute() {
                if (query.includes('UPDATE scan_job')) {
                  updates.push(args);
                }
                return Promise.resolve({ rows: [] as T[] } as Result<T>);
              },
            };
          },
        };
      },
    };
    const idleRepo = new FaultlineRepository(dbIdle);
    const queuedAnalyze: unknown[] = [];
    const queuedPages: unknown[] = [];

    await processScanPage(
      { jobId: 'scan-2', projectKeys: ['PAY'], processedCount: 0 },
      {
        repo: idleRepo,
        searchPage: () =>
          Promise.resolve({ issueIds: ['1', '2'], nextPageToken: 'tok-2' }),
        pushAnalyze: (jobs) => {
          queuedAnalyze.push(...jobs);
          return Promise.resolve();
        },
        pushNextPage: (next) => {
          queuedPages.push(next);
          return Promise.resolve();
        },
      },
    );

    expect(queuedAnalyze).toHaveLength(2);
    expect(queuedPages).toHaveLength(1);
    expect(updates[0]?.[0]).toBe('running');
  });

  it('loads sample tickets idempotently without duplicates and queues them directly', async () => {
    const existing = new Set<string>([SAMPLE_TICKETS[0]!.summary]);
    let createdCount = 0;
    const queued: unknown[] = [];

    const req: JiraRequester = (url) => {
      if (url.value.includes('/search/jql')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              issues: [{ id: '900', fields: { summary: SAMPLE_TICKETS[0]!.summary } }],
            }),
        });
      }
      createdCount += 1;
      return Promise.resolve({
        ok: true,
        status: 201,
        json: () =>
          Promise.resolve({ id: String(900 + createdCount), key: `PAY-${createdCount}` }),
      });
    };

    const res = await loadSampleTickets({
      projectKey: 'PAY',
      requestAsUser: req,
      pushJobs: (jobs) => {
        queued.push(...jobs);
        return Promise.resolve();
      },
    });

    expect(res.skippedExisting).toBe(1);
    expect(res.createdKeys).toHaveLength(SAMPLE_TICKETS.length - 1);
    expect(existing.size).toBe(1);
    expect(queued).toHaveLength(SAMPLE_TICKETS.length);
  });
});
