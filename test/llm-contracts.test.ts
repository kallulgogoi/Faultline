import { describe, expect, it } from 'vitest';
import {
  AnalyzerError,
  type Analyzer,
  type AnalyzerTicketInput,
  type ClassifySide,
  validateClassifyResult,
  validateExtractResult,
} from '../src/core/contracts';
import { createValidatedAnalyzer, getAnalyzer } from '../src/llm/index';

const pay41: AnalyzerTicketInput = {
  issueId: '10041',
  issueKey: 'PAY-41',
  summary: 'Move Customer API to plan IDs',
  description: 'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
};

const mob17: AnalyzerTicketInput = {
  issueId: '10017',
  issueKey: 'MOB-17',
  summary: 'Gold badge on profile',
  description: "Show a gold badge on the profile screen when the customer's tier is `gold`.",
};

describe('Analyzer contract and DemoAnalyzer', () => {
  it('labels demo analyzer as not AI and extracts/classifies demo tickets', async () => {
    const analyzer = getAnalyzer();
    expect(analyzer.isDemo).toBe(true);
    expect(analyzer.label).toBe('Demo analyzer (not AI)');

    const resA = await analyzer.extract(pay41, []);
    const resB = await analyzer.extract(mob17, ['customer.tier']);

    expect(resA.entries.map((e) => [e.entity, e.operation])).toEqual([
      ['customer.tier', 'remove'],
      ['customer.plan_id', 'add'],
    ]);
    expect(resB.entries.map((e) => [e.entity, e.operation])).toEqual([
      ['customer.tier', 'depend_on'],
    ]);

    const sideA: ClassifySide = { ...pay41, footprint: resA.entries[0]! };
    const sideB: ClassifySide = { ...mob17, footprint: resB.entries[0]! };
    const verdict = await analyzer.classify(sideA, sideB, 'customer.tier');

    expect(verdict.verdict).toBe('conflict');
    expect(verdict.direction).toBe('a_before_b');
    expect(verdict.confidence).toBe('high');
    expect(verdict.usage.inputTokens).toBeGreaterThan(0);
  });

  it('drops extract entries whose quotes do not appear in normalized ticket text', () => {
    const validated = validateExtractResult(
      {
        entries: [
          {
            entity: 'customer.tier',
            entityType: 'api',
            operation: 'remove',
            assumption: 'ok',
            quote: 'Replace   the `tier`   string in the Customer API response',
          },
          {
            entity: 'customer.ghost',
            entityType: 'api',
            operation: 'remove',
            assumption: 'hallucinated',
            quote: 'this text does not exist anywhere',
          },
        ],
        usage: { inputTokens: 10, outputTokens: 20 },
      },
      pay41,
    );

    expect(validated.entries).toHaveLength(1);
    expect(validated.entries[0]?.entity).toBe('customer.tier');
  });

  it('rejects invalid operations and unverified classify quotes', async () => {
    const badAnalyzer: Analyzer = {
      version: 'bad-v1',
      isDemo: false,
      label: 'Bad',
      extract() {
        return Promise.resolve({
          entries: [
            {
              entity: 'customer.tier',
              entityType: 'api',
              operation: 'destroy' as never,
              assumption: 'bad op',
              quote: 'Replace the `tier` string',
            },
          ],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
      classify() {
        return Promise.resolve({
          verdict: 'conflict',
          direction: 'a_before_b',
          suggestedOrder: 'PAY-41 first',
          reason: 'mismatch',
          quoteA: 'invented quote',
          quoteB: "when the customer's tier is `gold`",
          confidence: 'high',
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    };

    const wrapped = createValidatedAnalyzer(badAnalyzer);
    await expect(wrapped.extract(pay41, [])).rejects.toBeInstanceOf(AnalyzerError);

    const sideA: ClassifySide = {
      ...pay41,
      footprint: {
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'remove',
        assumption: 'x',
        quote: 'Replace the `tier` string',
      },
    };
    const sideB: ClassifySide = {
      ...mob17,
      footprint: {
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'depend_on',
        assumption: 'y',
        quote: "when the customer's tier is `gold`",
      },
    };

    await expect(wrapped.classify(sideA, sideB, 'customer.tier')).rejects.toThrow(
      /quoteA does not appear/,
    );
    expect(() =>
      validateClassifyResult(
        {
          verdict: 'conflict',
          direction: 'a_before_b',
          suggestedOrder: '',
          reason: 'ok',
          quoteA: 'Replace the `tier` string',
          quoteB: "when the customer's tier is `gold`",
          confidence: 'high',
          usage: { inputTokens: 5, outputTokens: 5 },
        },
        pay41,
        mob17,
      ),
    ).not.toThrow();
  });
});
