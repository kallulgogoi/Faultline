import { describe, expect, it, vi } from 'vitest';
import type { Result } from '@forge/sql';
import { computeContentHash } from '../src/core/content-hash';
import { processIssueJob } from '../src/consumers/stage1-2-extract-and-match';
import { FaultlineRepository, type IssueStateRow, type SqlExecutor } from '../src/db/faultline-repository';
import { getAnalyzer } from '../src/llm/index';
import { type JiraIssueSnapshot } from '../src/jira/jira-issue-reader';
import { handleIssueTrigger } from '../src/triggers/jira-issue-events';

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
                function: { name: 'record_footprint', arguments: { items: [] } },
              },
            ],
          },
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  ),
}));

function createMockRepo(initialState: IssueStateRow | null = null): {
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
              queries.push(query.split('\n')[0]?.trim() ?? query);
              if (query.includes('FROM issue_state') && initialState) {
                return Promise.resolve({ rows: [initialState] } as Result<T>);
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

const pay41Snapshot: JiraIssueSnapshot = {
  issueId: '10041',
  issueKey: 'PAY-41',
  projectKey: 'PAY',
  summary: 'Move Customer API to plan IDs',
  descriptionText: 'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
  isOpen: true,
};

describe('trigger and enabled projects', () => {
  it('skips disabled projects and queues deleted issues', async () => {
    const pushed: unknown[] = [];
    await handleIssueTrigger(
      {
        eventType: 'avi:jira:created:issue',
        issue: { id: '10041', fields: { project: { key: 'OTHER' } } },
      },
      (job) => {
        pushed.push(job);
        return Promise.resolve();
      },
      () => Promise.resolve(['PAY', 'MOB']),
    );
    expect(pushed).toHaveLength(0);

    await handleIssueTrigger(
      {
        eventType: 'avi:jira:deleted:issue',
        issue: { id: '10041' },
      },
      (job) => {
        pushed.push(job);
        return Promise.resolve();
      },
      () => Promise.resolve(['PAY', 'MOB']),
    );
    expect(pushed).toEqual([
      { kind: 'deleted', issueId: '10041', eventType: 'avi:jira:deleted:issue' },
    ]);
  });
});

describe('stages 1 and 2 pipeline edge cases', () => {
  it('handles deleted issues by cleaning up DB rows without calling analyzer', async () => {
    const { repo, queries } = createMockRepo();
    const analyzer = getAnalyzer();
    const extractSpy = vi.spyOn(analyzer, 'extract');

    const outcome = await processIssueJob(
      { kind: 'deleted', issueId: '10041', eventType: 'avi:jira:deleted:issue' },
      {
        repo,
        analyzer,
        fetchIssue: () => Promise.resolve(null),
        getEnabledProjects: () => ['PAY'],
      },
    );

    expect(outcome.action).toBe('deleted');
    expect(extractSpy).not.toHaveBeenCalled();
    expect(queries.some((q) => q.startsWith('DELETE FROM issue_state'))).toBe(true);
  });

  it('skips unchanged open tickets (duplicate events / assignee-only edits)', async () => {
    const hash = computeContentHash(pay41Snapshot.summary, pay41Snapshot.descriptionText);
    const { repo } = createMockRepo({
      issue_id: 10041,
      issue_key: 'PAY-41',
      project_key: 'PAY',
      summary: pay41Snapshot.summary,
      description_text: pay41Snapshot.descriptionText,
      content_hash: hash,
      footprint_version: 1,
      analysis_status: 'analyzed',
      is_open: 1,
      updated_at: 1,
    });
    const analyzer = getAnalyzer();
    const extractSpy = vi.spyOn(analyzer, 'extract');

    const outcome = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:updated:issue' },
      {
        repo,
        analyzer,
        fetchIssue: () => Promise.resolve(pay41Snapshot),
        getEnabledProjects: () => ['PAY'],
      },
    );

    expect(outcome.action).toBe('unchanged');
    expect(extractSpy).not.toHaveBeenCalled();
  });

  it('retries Stage 3/4 from stored footprints after a prior classification failure', async () => {
    const hash = computeContentHash(pay41Snapshot.summary, pay41Snapshot.descriptionText);
    const existingState: IssueStateRow = {
      issue_id: 10041,
      issue_key: 'PAY-41',
      project_key: 'PAY',
      summary: pay41Snapshot.summary,
      description_text: pay41Snapshot.descriptionText,
      content_hash: hash,
      footprint_version: 1,
      analysis_status: 'error',
      is_open: 1,
      updated_at: 1,
    };
    const updateStatus = vi.fn(() => Promise.resolve());
    const getCurrentFootprints = vi.fn(() => Promise.resolve([
      {
        id: 'fp-1',
        issue_id: 10041,
        version: 1,
        entity_key: 'customer.tier',
        entity_type: 'api' as const,
        operation: 'remove' as const,
        assumption: 'Consumers migrate to plan_id',
        quote: 'Replace the `tier` string in the Customer API response',
      },
    ]));
    const repo = {
      getIssueState: () => Promise.resolve(existingState),
      getCurrentFootprints,
      findCandidateFootprints: () => Promise.resolve([]),
      updateIssueStatus: updateStatus,
    } as unknown as FaultlineRepository;
    const analyzer = getAnalyzer();
    const extractSpy = vi.spyOn(analyzer, 'extract');

    const outcome = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:updated:issue' },
      {
        repo,
        analyzer,
        fetchIssue: () => Promise.resolve(pay41Snapshot),
        getEnabledProjects: () => ['PAY'],
      },
    );

    expect(outcome.action).toBe('analyzed');
    expect(getCurrentFootprints).toHaveBeenCalledTimes(1);
    expect(extractSpy).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith('10041', 'analyzed', expect.any(Number));
  });

  it('handles closed and reopened tickets without re-extracting unchanged reopened text', async () => {
    const hash = computeContentHash(pay41Snapshot.summary, pay41Snapshot.descriptionText);
    const { repo, queries } = createMockRepo({
      issue_id: 10041,
      issue_key: 'PAY-41',
      project_key: 'PAY',
      summary: pay41Snapshot.summary,
      description_text: pay41Snapshot.descriptionText,
      content_hash: hash,
      footprint_version: 1,
      analysis_status: 'analyzed',
      is_open: 0,
      updated_at: 1,
    });
    const analyzer = getAnalyzer();
    const extractSpy = vi.spyOn(analyzer, 'extract');

    const closedOutcome = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:updated:issue' },
      {
        repo,
        analyzer,
        fetchIssue: () => Promise.resolve({ ...pay41Snapshot, isOpen: false }),
        getEnabledProjects: () => ['PAY'],
      },
    );
    expect(closedOutcome.action).toBe('closed');

    const reopenedOutcome = await processIssueJob(
      { kind: 'upsert', issueId: '10041', eventType: 'avi:jira:updated:issue' },
      {
        repo,
        analyzer,
        fetchIssue: () => Promise.resolve(pay41Snapshot),
        getEnabledProjects: () => ['PAY'],
      },
    );
    expect(reopenedOutcome.action).toBe('analyzed');
    expect(extractSpy).not.toHaveBeenCalled();
    expect(queries.some((q) => q.startsWith('UPDATE issue_state SET is_open = ?'))).toBe(true);
  });
});
