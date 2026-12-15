export const ENTITY_TYPES = [
  'api',
  'database',
  'function',
  'event',
  'config',
  'screen',
  'job',
  'permission',
] as const;

export type EntityType = (typeof ENTITY_TYPES)[number];

export const OPERATIONS = [
  'add',
  'change',
  'remove',
  'rename',
  'depend_on',
] as const;

export type Operation = (typeof OPERATIONS)[number];

export const COLLISION_VERDICTS = [
  'conflict',
  'ordering_dependency',
  'duplicate_work',
  'benign_overlap',
] as const;

export type CollisionVerdict = (typeof COLLISION_VERDICTS)[number];

export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;

export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const COLLISION_DIRECTIONS = ['a_before_b', 'b_before_a', 'none'] as const;

export type CollisionDirection = (typeof COLLISION_DIRECTIONS)[number];

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface AnalyzerTicketInput {
  readonly issueId: string;
  readonly issueKey: string;
  readonly summary: string;
  readonly description: string;
}

export interface FootprintEntry {
  readonly entity: string;
  readonly entityType: EntityType;
  readonly operation: Operation;
  readonly assumption: string;
  readonly quote: string;
}

export interface ExtractResult {
  readonly entries: readonly FootprintEntry[];
  readonly usage: TokenUsage;
}

export interface ClassifySide extends AnalyzerTicketInput {
  /** Relevant extracted footprints for this ticket in the shortlisted pair. */
  readonly footprints: readonly FootprintEntry[];
}

export interface SharedEntityMatch {
  readonly entity: string;
  readonly footprintA: FootprintEntry;
  readonly footprintB: FootprintEntry;
}

export interface ClassifyResult {
  readonly primaryEntity: string;
  readonly verdict: CollisionVerdict;
  readonly direction: CollisionDirection;
  readonly suggestedOrder: string;
  readonly reason: string;
  readonly quoteA: string;
  readonly quoteB: string;
  readonly confidence: ConfidenceLevel;
  readonly usage: TokenUsage;
}

export type AnalyzerErrorCode =
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'UPSTREAM_ERROR'
  | 'INVALID_OUTPUT'
  | 'BUDGET_EXCEEDED';

export class AnalyzerError extends Error {
  readonly code: AnalyzerErrorCode;
  readonly retryable: boolean;

  constructor(message: string, code: AnalyzerErrorCode, retryable: boolean) {
    super(message);
    this.name = 'AnalyzerError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface Analyzer {
  readonly version: string;
  readonly isDemo: boolean;
  readonly label: string;
  extract(
    ticket: AnalyzerTicketInput,
    knownEntities: readonly string[],
  ): Promise<ExtractResult>;
  classify(
    sideA: ClassifySide,
    sideB: ClassifySide,
    sharedEntities: readonly SharedEntityMatch[],
  ): Promise<ClassifyResult>;
}

const MAX_ENTITY_LENGTH = 120;
const MAX_ASSUMPTION_LENGTH = 500;
const MAX_QUOTE_LENGTH = 500;
const MAX_REASON_LENGTH = 500;
const MAX_ENTRIES_PER_TICKET = 25;

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function buildTicketSearchText(summary: string, description: string): string {
  return normalizeWhitespace(`${summary} ${description}`);
}

export function verifyQuoteInText(quote: string, fullText: string): boolean {
  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote.length === 0) {
    return false;
  }
  const normalizedText = normalizeWhitespace(fullText);
  return normalizedText.includes(normalizedQuote);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function validateTokenUsage(usage: unknown): TokenUsage {
  if (typeof usage !== 'object' || usage === null) {
    throw new AnalyzerError('Missing token usage object', 'INVALID_OUTPUT', false);
  }
  const candidate = usage as Record<string, unknown>;
  if (!isNonNegativeInt(candidate.inputTokens) || !isNonNegativeInt(candidate.outputTokens)) {
    throw new AnalyzerError('Invalid token usage counts', 'INVALID_OUTPUT', false);
  }
  return {
    inputTokens: candidate.inputTokens,
    outputTokens: candidate.outputTokens,
  };
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function validateNonEmptyString(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== 'string') {
    throw new AnalyzerError(`Field ${field} must be a string`, 'INVALID_OUTPUT', false);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AnalyzerError(`Field ${field} must not be empty`, 'INVALID_OUTPUT', false);
  }
  if (trimmed.length > maxLength) {
    throw new AnalyzerError(
      `Field ${field} exceeds max length ${maxLength}`,
      'INVALID_OUTPUT',
      false,
    );
  }
  return trimmed;
}

export function validateExtractResult(
  raw: unknown,
  ticket: AnalyzerTicketInput,
): ExtractResult {
  if (typeof raw !== 'object' || raw === null) {
    throw new AnalyzerError('Extract result must be an object', 'INVALID_OUTPUT', false);
  }
  const obj = raw as Record<string, unknown>;
  const usage = validateTokenUsage(obj.usage);
  if (!Array.isArray(obj.entries)) {
    throw new AnalyzerError('Extract entries must be an array', 'INVALID_OUTPUT', false);
  }
  if (obj.entries.length > MAX_ENTRIES_PER_TICKET) {
    throw new AnalyzerError('Too many footprint entries', 'INVALID_OUTPUT', false);
  }

  const fullText = buildTicketSearchText(ticket.summary, ticket.description);
  const validEntries: FootprintEntry[] = [];

  for (const item of obj.entries) {
    if (typeof item !== 'object' || item === null) {
      throw new AnalyzerError('Footprint entry must be an object', 'INVALID_OUTPUT', false);
    }
    const entry = item as Record<string, unknown>;
    const entity = validateNonEmptyString(entry.entity, 'entity', MAX_ENTITY_LENGTH);
    if (!isOneOf(entry.entityType, ENTITY_TYPES)) {
      throw new AnalyzerError('Unknown entityType in footprint', 'INVALID_OUTPUT', false);
    }
    if (!isOneOf(entry.operation, OPERATIONS)) {
      throw new AnalyzerError('Unknown operation in footprint', 'INVALID_OUTPUT', false);
    }
    const assumption = validateNonEmptyString(
      entry.assumption,
      'assumption',
      MAX_ASSUMPTION_LENGTH,
    );
    const quote = validateNonEmptyString(entry.quote, 'quote', MAX_QUOTE_LENGTH);

    // Chapter 12.1 step 6: drop entries whose quote does not appear in normalized ticket text.
    if (!verifyQuoteInText(quote, fullText)) {
      continue;
    }

    validEntries.push({
      entity,
      entityType: entry.entityType,
      operation: entry.operation,
      assumption,
      quote,
    });
  }

  return { entries: validEntries, usage };
}

export function validateClassifyResult(
  raw: unknown,
  sideA: AnalyzerTicketInput,
  sideB: AnalyzerTicketInput,
  sharedEntities: readonly SharedEntityMatch[],
): ClassifyResult {
  if (typeof raw !== 'object' || raw === null) {
    throw new AnalyzerError('Classify result must be an object', 'INVALID_OUTPUT', false);
  }
  const obj = raw as Record<string, unknown>;
  const usage = validateTokenUsage(obj.usage);
  if (sharedEntities.length === 0) {
    throw new AnalyzerError('Classification requires at least one shared entity', 'INVALID_OUTPUT', false);
  }
  for (const relationship of sharedEntities) {
    if (
      relationship.entity.trim().length === 0 ||
      relationship.footprintA.entity !== relationship.entity ||
      relationship.footprintB.entity !== relationship.entity
    ) {
      throw new AnalyzerError('Shared entity footprints do not match their canonical entity', 'INVALID_OUTPUT', false);
    }
  }

  if (!isOneOf(obj.verdict, COLLISION_VERDICTS)) {
    throw new AnalyzerError('Unknown collision verdict', 'INVALID_OUTPUT', false);
  }
  if (!isOneOf(obj.direction, COLLISION_DIRECTIONS)) {
    throw new AnalyzerError('Unknown collision direction', 'INVALID_OUTPUT', false);
  }
  if (obj.verdict === 'ordering_dependency' && obj.direction === 'none') {
    throw new AnalyzerError('Ordering dependency requires an execution direction', 'INVALID_OUTPUT', false);
  }
  if (obj.verdict !== 'ordering_dependency' && obj.direction !== 'none') {
    throw new AnalyzerError('Only ordering dependencies may specify an execution direction', 'INVALID_OUTPUT', false);
  }
  if (!isOneOf(obj.confidence, CONFIDENCE_LEVELS)) {
    throw new AnalyzerError('Unknown confidence level', 'INVALID_OUTPUT', false);
  }

  const primaryEntity = validateNonEmptyString(
    obj.primaryEntity,
    'primaryEntity',
    MAX_ENTITY_LENGTH,
  );
  const primaryRelationships = sharedEntities.filter(
    (relationship) => relationship.entity === primaryEntity,
  );
  if (primaryRelationships.length === 0) {
    throw new AnalyzerError('primaryEntity is not one of the shared entities', 'INVALID_OUTPUT', false);
  }

  const suggestedOrder =
    obj.verdict === 'ordering_dependency'
      ? obj.direction === 'a_before_b'
        ? `${sideA.issueKey} first, then ${sideB.issueKey}`
        : `${sideB.issueKey} first, then ${sideA.issueKey}`
      : obj.verdict === 'conflict'
        ? 'Resolve the conflict before scheduling either ticket.'
        : obj.verdict === 'duplicate_work'
          ? 'Consolidate the duplicate work before scheduling implementation.'
          : 'No strict execution order is required.';
  const reason = validateNonEmptyString(obj.reason, 'reason', MAX_REASON_LENGTH);
  const quoteA = validateNonEmptyString(obj.quoteA, 'quoteA', MAX_QUOTE_LENGTH);
  const quoteB = validateNonEmptyString(obj.quoteB, 'quoteB', MAX_QUOTE_LENGTH);

  const textA = buildTicketSearchText(sideA.summary, sideA.description);
  const textB = buildTicketSearchText(sideB.summary, sideB.description);

  if (!verifyQuoteInText(quoteA, textA)) {
    throw new AnalyzerError('quoteA does not appear in ticket A text', 'INVALID_OUTPUT', false);
  }
  if (!verifyQuoteInText(quoteB, textB)) {
    throw new AnalyzerError('quoteB does not appear in ticket B text', 'INVALID_OUTPUT', false);
  }
  const supportsPrimaryRelationship = primaryRelationships.some(
    (relationship) =>
      verifyQuoteInText(quoteA, relationship.footprintA.quote) &&
      verifyQuoteInText(quoteB, relationship.footprintB.quote),
  );
  if (!supportsPrimaryRelationship) {
    throw new AnalyzerError('Quotes do not support the selected primary shared entity relationship', 'INVALID_OUTPUT', false);
  }

  return {
    primaryEntity,
    verdict: obj.verdict,
    direction: obj.direction,
    suggestedOrder,
    reason,
    quoteA,
    quoteB,
    confidence: obj.confidence,
    usage,
  };
}
