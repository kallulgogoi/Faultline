import { describe, expect, it } from 'vitest';
import { OPERATIONS } from '../src/core/contracts';
import { adfToText } from '../src/core/adf-to-text';
import { normalizeEntityName, resolveEntityAlias } from '../src/core/entity-normalizer';
import { computeContentHash } from '../src/core/content-hash';
import {
  canonicalPair,
  evaluateOperationPair,
  operationRiskScore,
  rankCandidates,
} from '../src/core/collision-rules-and-ranking';

describe('adfToText', () => {
  it('handles empty, null, undefined, and plain strings', () => {
    expect(adfToText(null)).toBe('');
    expect(adfToText(undefined)).toBe('');
    expect(adfToText('')).toBe('');
    expect(adfToText('  hello\r\nworld  ')).toBe('hello\nworld');
  });

  it('extracts nested ADF structures including lists, mentions, cards, and code blocks', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'heading',
          content: [{ type: 'text', text: 'API Change' }],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    { type: 'text', text: 'Ping ' },
                    { type: 'mention', attrs: { text: '@alice' } },
                    { type: 'hardBreak' },
                    { type: 'inlineCard', attrs: { url: 'https://example.com/spec' } },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'codeBlock',
          content: [{ type: 'text', text: 'plan_id: number' }],
        },
      ],
    };

    const text = adfToText(doc);
    expect(text).toContain('API Change');
    expect(text).toContain('Ping @alice\nhttps://example.com/spec');
    expect(text).toContain('plan_id: number');
  });

  it('preserves non-English Unicode text and handles very long input', () => {
    const unicodeDoc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '顧客の階層 tier を更新する 🚀 café naïve' },
          ],
        },
      ],
    };
    expect(adfToText(unicodeDoc)).toBe('顧客の階層 tier を更新する 🚀 café naïve');

    const longParagraphs = Array.from({ length: 2000 }, (_, i) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: `Line ${i} customer.tier` }],
    }));
    const longText = adfToText({ type: 'doc', content: longParagraphs });
    expect(longText).toContain('Line 0 customer.tier');
    expect(longText).toContain('Line 1999 customer.tier');
  });
});

describe('entities and content hash', () => {
  it('normalizes entity names and resolves aliases', () => {
    expect(normalizeEntityName('  Customer / Tier  ')).toBe('customer.tier');
    expect(normalizeEntityName('customer..plan_id')).toBe('customer.plan_id');

    const aliases = {
      'Customer Level': 'customer.tier',
      'tier.alias': 'customer level',
    };
    expect(resolveEntityAlias('tier.alias', aliases)).toBe('customer.tier');
  });

  it('computes stable hashes across whitespace differences and detects text changes', () => {
    const h1 = computeContentHash('Move   API', 'Replace   `tier`');
    const h2 = computeContentHash('Move API', 'Replace `tier`');
    const h3 = computeContentHash('Move API', 'Replace `plan_id`');
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toHaveLength(64);
  });
});

describe('rules, candidate ranking, and pair ordering', () => {
  it('keeps depend_on + depend_on candidates for assumption-compatibility analysis', () => {
    for (const opA of OPERATIONS) {
      for (const opB of OPERATIONS) {
        expect(evaluateOperationPair(opA, opB).sendToAi).toBe(true);
      }
    }
  });

  it('filters only clearly identical read/read assumptions as obvious benign overlap', () => {
    const sameAssumption = {
      otherIssueId: '101',
      sharedEntity: 'customer.tier',
      opSelf: 'depend_on' as const,
      opOther: 'depend_on' as const,
      assumptionSelf: 'The field is a string containing the customer tier',
      assumptionOther: '  The field is a string containing the customer tier  ',
      entityTypeSelf: 'api' as const,
      entityTypeOther: 'api' as const,
    };
    const contradictoryAssumptions = {
      ...sameAssumption,
      otherIssueId: '102',
      assumptionOther: 'The field is an integer tier identifier',
    };

    const ranked = rankCandidates([sameAssumption, contradictoryAssumptions], 10);
    expect(ranked.selected.map((pair) => pair.otherIssueId)).toEqual(['102']);
    expect(ranked.selected[0]?.matches).toHaveLength(1);
  });

  it('groups all shared footprint matches before ranking and limiting distinct ticket pairs', () => {
    const candidates = [
      { otherIssueId: '101', sharedEntity: 'customer.tier', opSelf: 'depend_on' as const, opOther: 'depend_on' as const },
      { otherIssueId: '101', sharedEntity: 'customer.plan_id', opSelf: 'add' as const, opOther: 'depend_on' as const },
      { otherIssueId: '101', sharedEntity: 'customer.status', opSelf: 'remove' as const, opOther: 'depend_on' as const },
      { otherIssueId: '102', sharedEntity: 'order.status', opSelf: 'change' as const, opOther: 'depend_on' as const },
      { otherIssueId: '103', sharedEntity: 'invoice.amount', opSelf: 'add' as const, opOther: 'depend_on' as const },
    ];

    const ranked = rankCandidates(candidates, 2);
    expect(ranked.hasMore).toBe(true);
    expect(ranked.selected.map((pair) => pair.otherIssueId)).toEqual(['101', '102']);
    expect(ranked.selected[0]?.matches.map((match) => match.sharedEntity)).toEqual([
      'customer.status',
      'customer.plan_id',
      'customer.tier',
    ]);
    expect(ranked.selected[0]?.riskScore).toBe(100);
    expect(operationRiskScore('remove', 'depend_on')).toBeGreaterThan(
      operationRiskScore('add', 'depend_on'),
    );
  });

  it('orders pairs with smaller issue ID first and rejects identical IDs', () => {
    expect(canonicalPair('10041', '10017')).toEqual({
      issueA: '10017',
      issueB: '10041',
      swapped: true,
    });
    expect(canonicalPair('9', '10')).toEqual({
      issueA: '9',
      issueB: '10',
      swapped: false,
    });
    expect(() => canonicalPair('100', '100')).toThrow();
  });
});
