import { describe, expect, it, vi } from 'vitest';
import {
  COLLISION_DIRECTIONS,
  COLLISION_VERDICTS,
  CONFIDENCE_LEVELS,
  ENTITY_TYPES,
  OPERATIONS,
  verifyQuoteInText,
} from '../src/core/contracts';
import { getAnalyzer } from '../src/llm/index';

vi.mock('@forge/llm', () => ({
  chat: vi.fn((prompt: { tools?: Array<{ function: { name: string } }>; messages: Array<{ content: string }> }) => {
    const toolName = prompt.tools?.[0]?.function.name;
    const userMsg = prompt.messages[1]?.content ?? '';
    if (toolName === 'record_footprint') {
      const items = userMsg.includes('Replace the `tier` string')
        ? [
            {
              entity: 'customer.tier',
              entityType: 'api',
              operation: 'remove',
              assumption: 'Consumers move to plan_id',
              quote: 'Replace the `tier` string in the Customer API response',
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
        usage: { input_tokens: 50, output_tokens: 20 },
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
                    reason: 'PAY-41 removes tier',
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
      usage: { input_tokens: 80, output_tokens: 30 },
    });
  }),
}));

describe('Analyzer contract suite against getAnalyzer()', () => {
  it('exposes valid version, label, and non-empty metadata', () => {
    const analyzer = getAnalyzer();
    expect(typeof analyzer.version).toBe('string');
    expect(analyzer.version.length).toBeGreaterThan(0);
    if (analyzer.isDemo) {
      expect(analyzer.label).toBe('Demo analyzer (not AI)');
    }
  });

  it('extract() returns schema-valid entries with exact quotes and token usage', async () => {
    const analyzer = getAnalyzer();
    const ticket = {
      issueId: '10041',
      issueKey: 'PAY-41',
      summary: 'Move Customer API to plan IDs',
      description:
        'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
    };

    const res = await analyzer.extract(ticket, ['customer.tier']);
    expect(Number.isInteger(res.usage.inputTokens)).toBe(true);
    expect(Number.isInteger(res.usage.outputTokens)).toBe(true);
    expect(res.usage.inputTokens).toBeGreaterThanOrEqual(0);
    expect(res.usage.outputTokens).toBeGreaterThanOrEqual(0);

    const fullText = `${ticket.summary} ${ticket.description}`;
    for (const entry of res.entries) {
      expect(ENTITY_TYPES).toContain(entry.entityType);
      expect(OPERATIONS).toContain(entry.operation);
      expect(entry.entity.length).toBeGreaterThan(0);
      expect(entry.assumption.length).toBeGreaterThan(0);
      expect(verifyQuoteInText(entry.quote, fullText)).toBe(true);
    }
  });

  it('extract() returns empty entries for vague tickets', async () => {
    const analyzer = getAnalyzer();
    const res = await analyzer.extract(
      {
        issueId: '999',
        issueKey: 'BUG-1',
        summary: 'Fix the profile bug',
        description: 'It looks broken sometimes.',
      },
      [],
    );
    expect(res.entries).toEqual([]);
  });

  it('classify() returns valid verdict, direction, confidence, quotes, and usage', async () => {
    const analyzer = getAnalyzer();
    const sideA = {
      issueId: '10041',
      issueKey: 'PAY-41',
      summary: 'Move Customer API to plan IDs',
      description:
        'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
      footprints: [{
        entity: 'customer.tier',
        entityType: 'api' as const,
        operation: 'remove' as const,
        assumption: 'Consumers move to plan_id',
        quote: 'Replace the `tier` string in the Customer API response',
      }],
    };
    const sideB = {
      issueId: '10017',
      issueKey: 'MOB-17',
      summary: 'Gold badge on profile',
      description:
        "Show a gold badge on the profile screen when the customer's tier is `gold`.",
      footprints: [{
        entity: 'customer.tier',
        entityType: 'api' as const,
        operation: 'depend_on' as const,
        assumption: 'tier exists',
        quote: "when the customer's tier is `gold`",
      }],
    };

    const verdict = await analyzer.classify(sideA, sideB, [{
      entity: 'customer.tier',
      footprintA: sideA.footprints[0]!,
      footprintB: sideB.footprints[0]!,
    }]);
    expect(COLLISION_VERDICTS).toContain(verdict.verdict);
    expect(COLLISION_DIRECTIONS).toContain(verdict.direction);
    expect(CONFIDENCE_LEVELS).toContain(verdict.confidence);
    expect(verdict.reason.length).toBeGreaterThan(0);
    expect(
      verifyQuoteInText(verdict.quoteA, `${sideA.summary} ${sideA.description}`),
    ).toBe(true);
    expect(
      verifyQuoteInText(verdict.quoteB, `${sideB.summary} ${sideB.description}`),
    ).toBe(true);
  });
});
