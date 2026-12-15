import { describe, expect, it, vi } from 'vitest';
import type { Result } from '@forge/sql';
import { AnalyzerError, type Analyzer } from '../src/core/contracts';
import { processIssueJob } from '../src/consumers/stage1-2-extract-and-match';
import { processScanPage } from '../src/consumers/backlog-scan-worker';
import { FaultlineRepository, type SqlExecutor } from '../src/db/faultline-repository';
import { getAnalyzer } from '../src/llm/index';

vi.mock('@forge/llm', () => ({
  chat: vi.fn(() =>
    Promise.resolve({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-1',
                type: 'function',
                index: 0,
                function: {
                  name: 'record_footprint',
                  arguments: {
                    items: [
                      {
                        entity: 'customer.tier',
                        entityType: 'api',
                        operation: 'remove',
                        assumption: 'move to plan_id',
                        quote: 'Replace the `tier` string in the Customer API response',
                      },
                    ],
                  },
                },
              },
            ],
          },
        },
      ],
      usage: { input_tokens: 60, output_tokens: 20 },
    }),
  ),
}));

function makeDb(opts: { failQuery?: boolean } = {}): {
  repo: FaultlineRepository;
  queries: string[];
} {
  const queries: string[] = [];
  const db: SqlExecutor = {
    prepare<T>(query: string) {
      return {
        bindParams() {
          return {
            execute() {
              if (opts.failQuery) {
                return Promise.reject(new Error('DB_NOT_READY'));
              }
              queries.push(query);
              return Promise.resolve({ rows: [] as T[] } as Result<T>);
            },
          };
        },
      };
    },
  };
  return { repo: new FaultlineRepository(db), queries };
}

describe('failure drills', () => {
  it('propagates retryable TIMEOUT and RATE_LIMITED errors after transient retry', async () => {
    const base = getAnalyzer();
    let timeoutCalls = 0;
    const timeoutAnalyzer: Analyzer = {
      ...base,
      extract() {
        timeoutCalls += 1;
        return Promise.reject(new AnalyzerError('timeout', 'TIMEOUT', true));
      },
      classify: (a, b, e) => base.classify(a, b, e),
    };

    const { repo } = makeDb();
    await expect(
      processIssueJob(
        { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:created:issue' },
        {
          repo,
          analyzer: timeoutAnalyzer,
          fetchIssue: () =>
            Promise.resolve({
              issueId: '10041',
              issueKey: 'PAY-41',
              projectKey: 'PAY',
              summary: 'Move API',
              descriptionText: 'Replace tier',
              isOpen: true,
            }),
          getEnabledProjects: () => ['PAY'],
        },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(timeoutCalls).toBe(2);

    let rateCalls = 0;
    const rateAnalyzer: Analyzer = {
      ...base,
      extract(t, k) {
        rateCalls += 1;
        if (rateCalls === 1) {
          return Promise.reject(
            new AnalyzerError('429', 'RATE_LIMITED', true),
          );
        }
        return base.extract(t, k);
      },
      classify: (a, b, e) => base.classify(a, b, e),
    };

    const recovered = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:created:issue' },
      {
        repo,
        analyzer: rateAnalyzer,
        fetchIssue: () =>
          Promise.resolve({
            issueId: '10041',
            issueKey: 'PAY-41',
            projectKey: 'PAY',
            summary: 'Move API',
            descriptionText:
              'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
            isOpen: true,
          }),
        getEnabledProjects: () => ['PAY'],
      },
    );
    expect(recovered.action).toBe('analyzed');
    expect(rateCalls).toBe(2);
  });

  it('rejects bad analyzer output without writing footprint and handles DB-not-ready', async () => {
    const base = getAnalyzer();
    const badOutputAnalyzer: Analyzer = {
      ...base,
      extract() {
        return Promise.resolve({
          entries: [
            {
              entity: 'x',
              entityType: 'api',
              operation: 'invalid_op' as never,
              assumption: 'a',
              quote: 'q',
            },
          ],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
      classify: (a, b, e) => base.classify(a, b, e),
    };
    const { createValidatedAnalyzer } = await import('../src/llm/index');
    const wrappedBad = createValidatedAnalyzer(badOutputAnalyzer);

    const { repo, queries } = makeDb();
    await expect(
      processIssueJob(
        { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:created:issue' },
        {
          repo,
          analyzer: wrappedBad,
          fetchIssue: () =>
            Promise.resolve({
              issueId: '10041',
              issueKey: 'PAY-41',
              projectKey: 'PAY',
              summary: 's',
              descriptionText: 'd',
              isOpen: true,
            }),
          getEnabledProjects: () => ['PAY'],
        },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_OUTPUT', retryable: false });
    expect(queries.some((q) => q.includes('INSERT INTO footprint'))).toBe(false);

    const dbDown = makeDb({ failQuery: true });
    await expect(
      processIssueJob(
        { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:created:issue' },
        {
          repo: dbDown.repo,
          analyzer: base,
          fetchIssue: () =>
            Promise.resolve({
              issueId: '10041',
              issueKey: 'PAY-41',
              projectKey: 'PAY',
              summary: 's',
              descriptionText: 'd',
              isOpen: true,
            }),
          getEnabledProjects: () => ['PAY'],
        },
      ),
    ).rejects.toThrow(/DB_NOT_READY/);
  });

  it('cleans up when ticket is deleted mid-job and handles multi-page large scans', async () => {
    const { repo, queries } = makeDb();
    const outcome = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:updated:issue' },
      {
        repo,
        analyzer: getAnalyzer(),
        fetchIssue: () => Promise.resolve(null),
        getEnabledProjects: () => ['PAY'],
      },
    );
    expect(outcome.action).toBe('deleted');
    expect(queries.some((q) => q.includes('DELETE FROM issue_state'))).toBe(true);

    const pushedAnalyze: unknown[] = [];
    const pushedPages: unknown[] = [];
    await processScanPage(
      { jobId: 'big-scan', projectKeys: ['PAY'], processedCount: 40 },
      {
        repo,
        searchPage: () =>
          Promise.resolve({
            issueIds: Array.from({ length: 20 }, (_, i) => String(i + 1)),
          }),
        pushAnalyze: (jobs) => {
          pushedAnalyze.push(...jobs);
          return Promise.resolve();
        },
        pushNextPage: (next) => {
          pushedPages.push(next);
          return Promise.resolve();
        },
      },
    );
    expect(pushedAnalyze).toHaveLength(20);
    expect(pushedPages).toHaveLength(0);
  });
});
