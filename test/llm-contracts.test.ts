import { describe, expect, it, vi } from 'vitest';
import {
  AnalyzerError,
  type Analyzer,
  type AnalyzerTicketInput,
  type ClassifySide,
  validateClassifyResult,
  validateExtractResult,
} from '../src/core/contracts';
import { ForgeLlmAnalyzer } from '../src/llm/forge-llm';
import { createValidatedAnalyzer, getAnalyzer } from '../src/llm/index';

vi.mock('@forge/llm', () => ({
  chat: vi.fn((prompt: { tools?: Array<{ function: { name: string } }>; messages: Array<{ content: string }> }) => {
    const toolName = prompt.tools?.[0]?.function.name;
    const userMsg = prompt.messages[1]?.content ?? '';
    if (toolName === 'record_footprint') {
      const items = userMsg.includes('Replace the `tier` string')
        ? [
            {
              entity: 'customer.tier',
              entityType: 'endpoint',
              operation: 'remove',
              assumption: 'Consumers move to plan_id',
              quote: 'Replace the `tier` string in the Customer API response',
            },
            {
              entity: 'customer.plan_id',
              entityType: 'field',
              operation: 'add',
              assumption: 'plan_id is numeric',
              quote: 'with a numeric `plan_id`',
            },
          ]
        : userMsg.includes("when the customer's tier is `gold`")
          ? [
              {
                entity: 'customer.tier',
                entityType: 'field',
                operation: 'depend_on',
                assumption: 'tier exists and can be gold',
                quote: "when the customer's tier is `gold`",
              },
            ]
          : [];
      return Promise.resolve({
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
                  function: { name: 'record_footprint', arguments: { items } },
                },
              ],
            },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 40 },
      });
    }
    return Promise.resolve({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-2',
                type: 'function',
                index: 0,
                function: {
                  name: 'record_collision',
                  arguments: {
                    primaryEntity: 'customer.tier',
                    verdict: 'ordering_dependency',
                    direction: 'b_before_a',
                    suggestedOrder: 'MOB-17 first, then PAY-41',
                    reason: 'PAY-41 removes tier that MOB-17 reads',
                    quoteA: 'Replace the `tier` string in the Customer API response',
                    quoteB: "when the customer's tier is `gold`",
                    confidence: 'high',
                  },
                },
              },
            ],
          },
        },
      ],
      usage: { input_tokens: 150, output_tokens: 55 },
    });
  }),
}));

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

describe('Analyzer contract and ForgeLlmAnalyzer', () => {
  it('uses Forge LLM (Claude) and extracts/classifies with entityType mapping', async () => {
    const analyzer = getAnalyzer();
    expect(analyzer.isDemo).toBe(false);
    expect(analyzer.label).toBe('Forge LLM (Claude)');

    const resA = await analyzer.extract(pay41, []);
    const resB = await analyzer.extract(mob17, ['customer.tier']);

    expect(resA.entries.map((e) => [e.entity, e.entityType, e.operation])).toEqual([
      ['customer.tier', 'api', 'remove'],
      ['customer.plan_id', 'api', 'add'],
    ]);
    expect(resB.entries.map((e) => [e.entity, e.operation])).toEqual([
      ['customer.tier', 'depend_on'],
    ]);

    const sideA: ClassifySide = { ...pay41, footprints: [resA.entries[0]!] };
    const sideB: ClassifySide = { ...mob17, footprints: [resB.entries[0]!] };
    const sharedEntities = [{
      entity: 'customer.tier',
      footprintA: resA.entries[0]!,
      footprintB: resB.entries[0]!,
    }];
    const verdict = await analyzer.classify(sideA, sideB, sharedEntities);

    expect(verdict.verdict).toBe('ordering_dependency');
    expect(verdict.direction).toBe('b_before_a');
    expect(verdict.confidence).toBe('high');
    expect(verdict.usage.inputTokens).toBe(150);
  });

  it('rejects malformed extraction payloads and unknown entity types, and tolerates optional usage', async () => {
    const missingItems = new ForgeLlmAnalyzer(() => Promise.resolve({
      choices: [{
        message: {
          tool_calls: [{
            function: { name: 'record_footprint', arguments: {} },
          }],
        },
      }],
      usage: { input_tokens: 1, output_tokens: 1 },
    } as never));
    await expect(missingItems.extract(pay41, [])).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
      retryable: false,
    });

    const unknownType = new ForgeLlmAnalyzer(() => Promise.resolve({
      choices: [{
        message: {
          tool_calls: [{
            function: {
              name: 'record_footprint',
              arguments: {
                items: [{
                  entity: 'customer.tier',
                  entityType: 'mystery_type',
                  operation: 'remove',
                  assumption: 'test',
                  quote: 'Replace the `tier` string',
                }],
              },
            },
          }],
        },
      }],
      usage: { input_tokens: 1, output_tokens: 1 },
    } as never));
    await expect(unknownType.extract(pay41, [])).rejects.toMatchObject({
      code: 'INVALID_OUTPUT',
      retryable: false,
    });

    const missingUsage = new ForgeLlmAnalyzer(() => Promise.resolve({
      choices: [{
        message: {
          tool_calls: [{
            function: { name: 'record_footprint', arguments: { items: [] } },
          }],
        },
      }],
    } as never));
    const noUsageResult = await missingUsage.extract(pay41, []);
    expect(noUsageResult.usage.inputTokens).toBeGreaterThan(0);
    expect(noUsageResult.usage.outputTokens).toBeGreaterThan(0);
  });

  it('maps rate limit and timeout errors from @forge/llm to retryable AnalyzerError', async () => {
    const rateLimited = new ForgeLlmAnalyzer(() =>
      Promise.reject(new Error('HTTP 429 rate limit exceeded')),
    );
    await expect(rateLimited.extract(pay41, [])).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
    });

    const timedOut = new ForgeLlmAnalyzer(() =>
      Promise.reject(new Error('Request timed out')),
    );
    await expect(timedOut.extract(pay41, [])).rejects.toMatchObject({
      code: 'TIMEOUT',
      retryable: true,
    });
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
          primaryEntity: 'customer.tier',
          verdict: 'ordering_dependency',
          direction: 'b_before_a',
          suggestedOrder: 'MOB-17 first, then PAY-41',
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
      footprints: [{
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'remove',
        assumption: 'x',
        quote: 'Replace the `tier` string',
      }],
    };
    const sideB: ClassifySide = {
      ...mob17,
      footprints: [{
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'depend_on',
        assumption: 'y',
        quote: "when the customer's tier is `gold`",
      }],
    };

    await expect(wrapped.classify(sideA, sideB, [{
      entity: 'customer.tier',
      footprintA: sideA.footprints[0]!,
      footprintB: sideB.footprints[0]!,
    }])).rejects.toThrow(
      /quoteA does not appear/,
    );
    expect(() =>
      validateClassifyResult(
        {
          primaryEntity: 'customer.tier',
          verdict: 'ordering_dependency',
          direction: 'b_before_a',
          suggestedOrder: '',
          reason: 'ok',
          quoteA: 'Replace the `tier` string',
          quoteB: "when the customer's tier is `gold`",
          confidence: 'high',
          usage: { inputTokens: 5, outputTokens: 5 },
        },
        pay41,
        mob17,
        [{ entity: 'customer.tier', footprintA: sideA.footprints[0]!, footprintB: sideB.footprints[0]! }],
      ),
    ).not.toThrow();

    expect(() =>
      validateClassifyResult(
        {
          primaryEntity: 'customer.unknown',
          verdict: 'benign_overlap',
          direction: 'none',
          suggestedOrder: '',
          reason: 'The tickets are compatible.',
          quoteA: 'Replace the `tier` string',
          quoteB: "when the customer's tier is `gold`",
          confidence: 'medium',
          usage: { inputTokens: 5, outputTokens: 5 },
        },
        pay41,
        mob17,
        [{ entity: 'customer.tier', footprintA: sideA.footprints[0]!, footprintB: sideB.footprints[0]! }],
      ),
    ).toThrow(/primaryEntity is not one of the shared entities/);

    expect(() =>
      validateClassifyResult(
        {
          primaryEntity: 'customer.tier',
          verdict: 'ordering_dependency',
          direction: 'none',
          suggestedOrder: '',
          reason: 'A strict order is required.',
          quoteA: 'Replace the `tier` string',
          quoteB: "when the customer's tier is `gold`",
          confidence: 'medium',
          usage: { inputTokens: 5, outputTokens: 5 },
        },
        pay41,
        mob17,
        [{ entity: 'customer.tier', footprintA: sideA.footprints[0]!, footprintB: sideB.footprints[0]! }],
      ),
    ).toThrow(/Ordering dependency requires an execution direction/);
  });
});
