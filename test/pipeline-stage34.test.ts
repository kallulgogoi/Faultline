import { describe, expect, it, vi } from 'vitest';
import type { Result } from '@forge/sql';
import { AnalyzerError, type Analyzer } from '../src/core/contracts';
import { ensureDailyBudget, runStage34Classification } from '../src/consumers/stage3-4-classify-and-verify';
import {
  type CollisionRow,
  type FootprintRow,
  FaultlineRepository,
  type SqlExecutor,
  type UsageDailyRow,
} from '../src/db/faultline-repository';
import { getAnalyzer } from '../src/llm/index';
import { type RankedCandidate, type ShortlistedCandidatePair } from '../src/consumers/stage1-2-extract-and-match';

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
                  name: 'record_collision',
                  arguments: {
                    primaryEntity: 'customer.tier',
                    verdict: 'ordering_dependency',
                    direction: 'a_before_b',
                    suggestedOrder: 'MOB-17 first, then PAY-41',
                    reason: 'PAY-41 removes tier',
                    quoteA: "when the customer's tier is `gold`",
                    quoteB: 'Replace the `tier` string in the Customer API response',
                    confidence: 'high',
                  },
                },
              },
            ],
          },
        },
      ],
      usage: { input_tokens: 100, output_tokens: 35 },
    }),
  ),
}));

function createStage34MockRepo(opts: {
  existingCollision?: CollisionRow | null;
  usageRow?: UsageDailyRow | null;
  otherFootprints?: FootprintRow[];
}): { repo: FaultlineRepository; upserts: unknown[][] } {
  const upserts: unknown[][] = [];
  const db: SqlExecutor = {
    prepare<T>(query: string) {
      return {
        bindParams(...args: unknown[]) {
          return {
            execute() {
              if (query.includes('FROM collision')) {
                return Promise.resolve({
                  rows: opts.existingCollision ? [opts.existingCollision] : [],
                } as Result<T>);
              }
              if (query.includes('FROM usage_daily')) {
                return Promise.resolve({
                  rows: opts.usageRow ? [opts.usageRow] : [],
                } as Result<T>);
              }
              if (query.includes('FROM footprint f')) {
                return Promise.resolve({ rows: opts.otherFootprints ?? [] } as Result<T>);
              }
              if (query.includes('INSERT INTO collision')) {
                upserts.push(args);
              }
              return Promise.resolve({ rows: [] as T[] } as Result<T>);
            },
          };
        },
      };
    },
  };
  return { repo: new FaultlineRepository(db), upserts };
}

const selfTicket = {
  issueId: '10041',
  issueKey: 'PAY-41',
  summary: 'Move Customer API to plan IDs',
  description: 'Replace the `tier` string in the Customer API response with a numeric `plan_id`. Also expose the currency code.',
};

const mobCandidate: RankedCandidate = {
  otherIssueId: '10017',
  sharedEntity: 'customer.tier',
  opSelf: 'remove',
  opOther: 'depend_on',
  selfEntry: {
    entity: 'customer.tier',
    entityType: 'api',
    operation: 'remove',
    assumption: 'Consumers move to plan_id',
    quote: 'Replace the `tier` string in the Customer API response',
  },
  otherRow: {
    id: 'f-1',
    issue_id: 10017,
    version: 1,
    entity_key: 'customer.tier',
    entity_type: 'api',
    operation: 'depend_on',
    assumption: 'tier exists',
    quote: "when the customer's tier is `gold`",
    issue_key: 'MOB-17',
    project_key: 'MOB',
    summary: 'Gold badge on profile',
    description_text: "Show a gold badge on the profile screen when the customer's tier is `gold`. The client also reads the numeric `plan_id` and reads the locale.",
    content_hash: 'hash-mob',
  },
};

const mobSecondaryCandidate: RankedCandidate = {
  ...mobCandidate,
  sharedEntity: 'customer.plan_id',
  opSelf: 'add',
  opOther: 'depend_on',
  selfEntry: {
    ...mobCandidate.selfEntry,
    entity: 'customer.plan_id',
    operation: 'add',
    assumption: 'The numeric plan_id is introduced',
    quote: 'with a numeric `plan_id`',
  },
  otherRow: {
    ...mobCandidate.otherRow,
    entity_key: 'customer.plan_id',
    operation: 'depend_on',
    assumption: 'plan_id is available to the client',
    quote: 'The client also reads the numeric `plan_id`',
    description_text: "Show a gold badge on the profile screen when the customer's tier is `gold`. The client also reads the numeric `plan_id` and reads the locale.",
  },
};

const mobPair: ShortlistedCandidatePair = {
  otherIssueId: '10017',
  matches: [mobCandidate, mobSecondaryCandidate],
  riskScore: 100,
};

describe('daily token budget', () => {
  it('checks the estimated next call even when no usage row exists yet', async () => {
    const { repo } = createStage34MockRepo({});
    await expect(ensureDailyBudget(repo, '2026-12-15', 100, 101)).rejects.toMatchObject({
      code: 'BUDGET_EXCEEDED',
      retryable: false,
    });
  });
});

describe('stages 3 and 4 classification', () => {
  it('classifies each shortlisted pair once using its highest-risk relationship during Phase 1', async () => {
    const { repo, upserts } = createStage34MockRepo({
      otherFootprints: [
        { id: 'f-tier', issue_id: 10017, version: 1, entity_key: 'customer.tier', entity_type: 'api', operation: 'depend_on', assumption: 'tier exists', quote: "when the customer's tier is `gold`" },
        { id: 'f-plan', issue_id: 10017, version: 1, entity_key: 'customer.plan_id', entity_type: 'api', operation: 'depend_on', assumption: 'plan_id exists', quote: 'The client also reads the numeric `plan_id`' },
        { id: 'f-locale', issue_id: 10017, version: 1, entity_key: 'customer.locale', entity_type: 'config', operation: 'depend_on', assumption: 'locale is available', quote: 'reads the locale' },
      ],
    });
    const analyzer = getAnalyzer();
    const classifySpy = vi.spyOn(analyzer, 'classify');

    const res = await runStage34Classification({
      repo,
      analyzer,
      selfTicket,
      selfHash: 'hash-pay',
      selfFootprints: [
        mobCandidate.selfEntry,
        mobSecondaryCandidate.selfEntry,
        { entity: 'customer.currency', entityType: 'api', operation: 'add', assumption: 'currency code is exposed', quote: 'expose the currency code' },
      ],
      candidates: [mobPair],
      usageDate: '2026-12-13',
      dailyBudget: 10_000,
    });

    expect(res).toEqual({ classified: 1, skipped: 0 });
    expect(classifySpy).toHaveBeenCalledTimes(1);
    expect(classifySpy.mock.calls[0]?.[0].issueKey).toBe('MOB-17');
    expect(classifySpy.mock.calls[0]?.[1].issueKey).toBe('PAY-41');
    expect(classifySpy.mock.calls[0]?.[0].footprints.map((item) => item.entity)).toEqual([
      'customer.tier',
      'customer.plan_id',
      'customer.locale',
    ]);
    expect(classifySpy.mock.calls[0]?.[1].footprints.map((item) => item.entity)).toEqual([
      'customer.tier',
      'customer.plan_id',
      'customer.currency',
    ]);
    expect(classifySpy.mock.calls[0]?.[2]).toHaveLength(2);
    expect(classifySpy.mock.calls[0]?.[2].map((item) => item.entity)).toEqual([
      'customer.tier',
      'customer.plan_id',
    ]);
    expect(classifySpy.mock.calls[0]?.[2][0]?.footprintA.operation).toBe('depend_on');
    expect(classifySpy.mock.calls[0]?.[2][0]?.footprintB.operation).toBe('remove');
    expect(upserts).toHaveLength(1);
    expect(upserts[0]?.[1]).toBe(10017);
    expect(upserts[0]?.[2]).toBe(10041);
  });

  it('skips dismissed pairs when hashes match, but re-classifies stale or changed pairs', async () => {
    const analyzer = getAnalyzer();
    const classifySpy = vi.spyOn(analyzer, 'classify');

    const dismissedMock = createStage34MockRepo({
      existingCollision: {
        id: 'c-1',
        issue_a: 10017,
        issue_b: 10041,
        entity_key: 'customer.tier',
        verdict: 'ordering_dependency',
        direction: 'a_before_b',
        suggested_order: 'MOB-17 first, then PAY-41',
        reason: 'r',
        confidence: 'high',
        quote_a: "when the customer's tier is `gold`",
        quote_b: 'Replace the `tier` string in the Customer API response',
        hash_a: 'hash-mob',
        hash_b: 'hash-pay',
        state: 'dismissed',
        updated_at: 1,
      },
    });

    const skippedRes = await runStage34Classification({
      repo: dismissedMock.repo,
      analyzer,
      selfTicket,
      selfHash: 'hash-pay',
      candidates: [mobPair],
      usageDate: '2026-12-13',
      dailyBudget: 10_000,
    });
    expect(skippedRes).toEqual({ classified: 0, skipped: 1 });
    expect(classifySpy).not.toHaveBeenCalled();

    const changedRes = await runStage34Classification({
      repo: dismissedMock.repo,
      analyzer,
      selfTicket,
      selfHash: 'hash-pay-v2',
      candidates: [mobPair],
      usageDate: '2026-12-13',
      dailyBudget: 10_000,
    });
    expect(changedRes).toEqual({ classified: 1, skipped: 0 });
    expect(classifySpy).toHaveBeenCalledTimes(1);
  });

  it('retries transient retryable errors and enforces daily token budget', async () => {
    const base = getAnalyzer();
    let calls = 0;
    const flakyAnalyzer: Analyzer = {
      version: base.version,
      isDemo: base.isDemo,
      label: base.label,
      extract: (t, k) => base.extract(t, k),
      classify(a, b, e) {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(
            new AnalyzerError('rate limited', 'RATE_LIMITED', true),
          );
        }
        return base.classify(a, b, e);
      },
    };

    const { repo } = createStage34MockRepo({});
    const retried = await runStage34Classification({
      repo,
      analyzer: flakyAnalyzer,
      selfTicket,
      selfHash: 'hash-pay',
      candidates: [mobPair],
      usageDate: '2026-12-13',
      dailyBudget: 10_000,
    });
    expect(retried.classified).toBe(1);
    expect(calls).toBe(2);

    const overBudget = createStage34MockRepo({
      usageRow: {
        usage_date: '2026-12-13',
        input_tokens: 9000,
        output_tokens: 1500,
        calls_count: 20,
      },
    });
    await expect(
      runStage34Classification({
        repo: overBudget.repo,
        analyzer: base,
        selfTicket,
        selfHash: 'hash-pay',
        candidates: [mobPair],
        usageDate: '2026-12-13',
        dailyBudget: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED', retryable: false });
  });
});
