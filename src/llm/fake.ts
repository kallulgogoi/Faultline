import {
  type Analyzer,
  type AnalyzerTicketInput,
  type ClassifyResult,
  type ClassifySide,
  type ExtractResult,
  type FootprintEntry,
  normalizeWhitespace,
} from '../core/contracts';

const PAY_41_TIER_QUOTE = 'Replace the `tier` string in the Customer API response';
const PAY_41_PLAN_ID_QUOTE = 'with a numeric `plan_id`';
const MOB_17_TIER_QUOTE = "when the customer's tier is `gold`";
const SUP_9_TIER_QUOTE = 'Display customer tier in support sidebar';
const ANA_3_PLAN_ID_QUOTE = 'Read numeric `plan_id` in billing export';
const PAY_55_INVOICE_QUOTE = 'Update invoice.pdf layout for tax breakdown';

function includesNormalized(haystack: string, needle: string): boolean {
  return normalizeWhitespace(haystack).includes(normalizeWhitespace(needle));
}

export class DemoAnalyzer implements Analyzer {
  readonly version = 'demo-v1';
  readonly isDemo = true;
  readonly label = 'Demo analyzer (not AI)';

  extract(
    ticket: AnalyzerTicketInput,
    _knownEntities: readonly string[],
  ): Promise<ExtractResult> {
    const combined = `${ticket.summary} ${ticket.description}`;
    const entries: FootprintEntry[] = [];

    if (includesNormalized(combined, PAY_41_TIER_QUOTE)) {
      entries.push({
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'remove',
        assumption: 'Consumers can move to plan_id',
        quote: PAY_41_TIER_QUOTE,
      });
    }

    if (includesNormalized(combined, PAY_41_PLAN_ID_QUOTE)) {
      entries.push({
        entity: 'customer.plan_id',
        entityType: 'api',
        operation: 'add',
        assumption: 'plan_id is numeric',
        quote: PAY_41_PLAN_ID_QUOTE,
      });
    }

    if (includesNormalized(combined, MOB_17_TIER_QUOTE)) {
      entries.push({
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'depend_on',
        assumption: 'tier exists and can be gold',
        quote: MOB_17_TIER_QUOTE,
      });
    }

    if (includesNormalized(combined, SUP_9_TIER_QUOTE)) {
      entries.push({
        entity: 'customer.tier',
        entityType: 'api',
        operation: 'depend_on',
        assumption: 'tier string is available on customer record',
        quote: SUP_9_TIER_QUOTE,
      });
    }

    if (includesNormalized(combined, ANA_3_PLAN_ID_QUOTE)) {
      entries.push({
        entity: 'customer.plan_id',
        entityType: 'api',
        operation: 'depend_on',
        assumption: 'numeric plan_id is present on Customer API response',
        quote: ANA_3_PLAN_ID_QUOTE,
      });
    }

    if (includesNormalized(combined, PAY_55_INVOICE_QUOTE)) {
      entries.push({
        entity: 'invoice.pdf',
        entityType: 'function',
        operation: 'change',
        assumption: 'Existing PDF template supports extra tax rows',
        quote: PAY_55_INVOICE_QUOTE,
      });
    }

    return Promise.resolve({
      entries,
      usage: {
        inputTokens: entries.length > 0 ? 80 : 30,
        outputTokens: entries.length * 25,
      },
    });
  }

  classify(
    sideA: ClassifySide,
    sideB: ClassifySide,
    sharedEntity: string,
  ): Promise<ClassifyResult> {
    const opA = sideA.footprint.operation;
    const opB = sideB.footprint.operation;

    if (
      sharedEntity === 'customer.tier' &&
      ((opA === 'remove' && opB === 'depend_on') ||
        (opA === 'depend_on' && opB === 'remove'))
    ) {
      const remover = opA === 'remove' ? sideA : sideB;
      const reader = opA === 'remove' ? sideB : sideA;
      return Promise.resolve({
        verdict: 'conflict',
        direction: opA === 'remove' ? 'a_before_b' : 'b_before_a',
        suggestedOrder: `${remover.issueKey} first, then update ${reader.issueKey} to use plan_id`,
        reason: `${remover.issueKey} removes a field that ${reader.issueKey} reads`,
        quoteA: sideA.footprint.quote,
        quoteB: sideB.footprint.quote,
        confidence: 'high',
        usage: { inputTokens: 120, outputTokens: 45 },
      });
    }

    if (opA === 'depend_on' && opB === 'depend_on') {
      return Promise.resolve({
        verdict: 'benign_overlap',
        direction: 'none',
        suggestedOrder: '',
        reason: `Both ${sideA.issueKey} and ${sideB.issueKey} only read ${sharedEntity}`,
        quoteA: sideA.footprint.quote,
        quoteB: sideB.footprint.quote,
        confidence: 'high',
        usage: { inputTokens: 90, outputTokens: 30 },
      });
    }

    if ((opA === 'add' && opB === 'depend_on') || (opA === 'depend_on' && opB === 'add')) {
      const adder = opA === 'add' ? sideA : sideB;
      const reader = opA === 'add' ? sideB : sideA;
      return Promise.resolve({
        verdict: 'ordering_dependency',
        direction: opA === 'add' ? 'a_before_b' : 'b_before_a',
        suggestedOrder: `${adder.issueKey} must ship before ${reader.issueKey}`,
        reason: `${reader.issueKey} depends on ${sharedEntity} added by ${adder.issueKey}`,
        quoteA: sideA.footprint.quote,
        quoteB: sideB.footprint.quote,
        confidence: 'medium',
        usage: { inputTokens: 110, outputTokens: 40 },
      });
    }

    if ((opA === 'add' && opB === 'add') || (opA === 'remove' && opB === 'remove')) {
      return Promise.resolve({
        verdict: 'duplicate_work',
        direction: 'none',
        suggestedOrder: `Merge or assign one owner between ${sideA.issueKey} and ${sideB.issueKey}`,
        reason: `Both tickets perform ${opA} on ${sharedEntity}`,
        quoteA: sideA.footprint.quote,
        quoteB: sideB.footprint.quote,
        confidence: 'medium',
        usage: { inputTokens: 110, outputTokens: 40 },
      });
    }

    return Promise.resolve({
      verdict: 'conflict',
      direction: 'none',
      suggestedOrder: `Coordinate changes to ${sharedEntity} between ${sideA.issueKey} and ${sideB.issueKey}`,
      reason: `Both tickets modify or depend on ${sharedEntity} (${opA} vs ${opB})`,
      quoteA: sideA.footprint.quote,
      quoteB: sideB.footprint.quote,
      confidence: 'medium',
      usage: { inputTokens: 110, outputTokens: 40 },
    });
  }
}
