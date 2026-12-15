import { type CollisionVerdict, type EntityType, type Operation } from './contracts';

export interface RuleDecision {
  readonly sendToAi: boolean;
  readonly defaultVerdict?: CollisionVerdict;
  readonly hint: string;
}

function pairKey(opA: Operation, opB: Operation): string {
  return opA <= opB ? `${opA}|${opB}` : `${opB}|${opA}`;
}

// Rules are deliberately conservative: operation names alone must not suppress
// a pair when the tickets' assumptions may still be incompatible.
const RULE_TABLE = new Map<string, RuleDecision>([
  [
    pairKey('depend_on', 'depend_on'),
    { sendToAi: true, hint: 'check_assumption_compatibility' },
  ],
  [pairKey('remove', 'depend_on'), { sendToAi: true, hint: 'likely_conflict_or_ordering' }],
  [pairKey('remove', 'change'), { sendToAi: true, hint: 'likely_conflict_or_ordering' }],
  [pairKey('rename', 'depend_on'), { sendToAi: true, hint: 'likely_conflict_or_ordering' }],
  [pairKey('rename', 'change'), { sendToAi: true, hint: 'likely_conflict_or_ordering' }],
  [pairKey('change', 'depend_on'), { sendToAi: true, hint: 'conflict_or_ordering' }],
  [pairKey('add', 'depend_on'), { sendToAi: true, hint: 'likely_ordering' }],
  [pairKey('add', 'add'), { sendToAi: true, hint: 'possible_duplicate' }],
  [pairKey('change', 'change'), { sendToAi: true, hint: 'conflict_or_benign' }],
  [pairKey('remove', 'remove'), { sendToAi: true, hint: 'possible_duplicate_or_conflict' }],
  [pairKey('add', 'change'), { sendToAi: true, hint: 'requires_classification' }],
  [pairKey('add', 'remove'), { sendToAi: true, hint: 'requires_classification' }],
  [pairKey('add', 'rename'), { sendToAi: true, hint: 'requires_classification' }],
]);

export function evaluateOperationPair(opA: Operation, opB: Operation): RuleDecision {
  return RULE_TABLE.get(pairKey(opA, opB)) ?? {
    sendToAi: true,
    hint: 'unlisted_pair',
  };
}

const RISK_SCORE_TABLE = new Map<string, number>([
  [pairKey('depend_on', 'depend_on'), 20],
  [pairKey('remove', 'depend_on'), 100],
  [pairKey('rename', 'depend_on'), 95],
  [pairKey('remove', 'change'), 90],
  [pairKey('rename', 'change'), 85],
  [pairKey('change', 'depend_on'), 75],
  [pairKey('change', 'change'), 70],
  [pairKey('add', 'remove'), 65],
  [pairKey('add', 'rename'), 60],
  [pairKey('add', 'change'), 55],
  [pairKey('add', 'depend_on'), 50],
  [pairKey('add', 'add'), 45],
  [pairKey('remove', 'remove'), 40],
]);

export function operationRiskScore(opA: Operation, opB: Operation): number {
  return RISK_SCORE_TABLE.get(pairKey(opA, opB)) ?? 50;
}

export interface CandidateMatch {
  readonly otherIssueId: string;
  readonly sharedEntity: string;
  readonly opSelf: Operation;
  readonly opOther: Operation;
  readonly assumptionSelf?: string;
  readonly assumptionOther?: string;
  readonly entityTypeSelf?: EntityType;
  readonly entityTypeOther?: EntityType;
}


function isObviouslyBenign(candidate: CandidateMatch): boolean {
  if (
    candidate.opSelf !== 'depend_on' ||
    candidate.opOther !== 'depend_on' ||
    !candidate.assumptionSelf ||
    !candidate.assumptionOther ||
    !candidate.entityTypeSelf ||
    candidate.entityTypeSelf !== candidate.entityTypeOther
  ) {
    return false;
  }
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
  return normalize(candidate.assumptionSelf) === normalize(candidate.assumptionOther);
}

export interface RankedCandidatePair<T extends CandidateMatch> {
  readonly otherIssueId: string;
  /** Every matching footprint relationship for this ticket pair. */
  readonly matches: readonly T[];
  /** Highest operation-pair risk score among this pair's relationships. */
  readonly riskScore: number;
}

export interface RankedCandidateResult<T extends CandidateMatch> {
  readonly selected: readonly RankedCandidatePair<T>[];
  readonly hasMore: boolean;
}

export function compareIssueIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface CanonicalPair {
  readonly issueA: string;
  readonly issueB: string;
  readonly swapped: boolean;
}

export function canonicalPair(issueIdA: string, issueIdB: string): CanonicalPair {
  const cmp = compareIssueIds(issueIdA, issueIdB);
  if (cmp === 0) {
    throw new Error(`Cannot form pair with identical issueId: ${issueIdA}`);
  }
  if (cmp < 0) {
    return { issueA: issueIdA, issueB: issueIdB, swapped: false };
  }
  return { issueA: issueIdB, issueB: issueIdA, swapped: true };
}

/**
 * Filters footprint relationships, groups them by the other ticket, ranks the
 * distinct ticket pairs, and only then applies maxCandidates. All relationships
 * for each selected pair remain attached to that pair.
 */
export function rankCandidates<T extends CandidateMatch>(
  candidates: readonly T[],
  maxCandidates = 10,
): RankedCandidateResult<T> {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 0) {
    throw new Error('maxCandidates must be a non-negative integer');
  }

  const grouped = new Map<string, T[]>();
  for (const candidate of candidates) {
    if (
      !evaluateOperationPair(candidate.opSelf, candidate.opOther).sendToAi ||
      isObviouslyBenign(candidate)
    ) {
      continue;
    }
    const group = grouped.get(candidate.otherIssueId) ?? [];
    group.push(candidate);
    grouped.set(candidate.otherIssueId, group);
  }

  const pairs: RankedCandidatePair<T>[] = [];
  for (const [otherIssueId, matches] of grouped) {
    const orderedMatches = [...matches].sort((left, right) => {
      const scoreDiff =
        operationRiskScore(right.opSelf, right.opOther) -
        operationRiskScore(left.opSelf, left.opOther);
      if (scoreDiff !== 0) return scoreDiff;
      const entityDiff = left.sharedEntity.localeCompare(right.sharedEntity);
      if (entityDiff !== 0) return entityDiff;
      const opSelfDiff = left.opSelf.localeCompare(right.opSelf);
      if (opSelfDiff !== 0) return opSelfDiff;
      return left.opOther.localeCompare(right.opOther);
    });

    pairs.push({
      otherIssueId,
      matches: orderedMatches,
      riskScore: orderedMatches.reduce(
        (highest, match) => Math.max(highest, operationRiskScore(match.opSelf, match.opOther)),
        0,
      ),
    });
  }

  pairs.sort((left, right) => {
    if (right.riskScore !== left.riskScore) {
      return right.riskScore - left.riskScore;
    }
    if (right.matches.length !== left.matches.length) {
      return right.matches.length - left.matches.length;
    }
    return compareIssueIds(left.otherIssueId, right.otherIssueId);
  });

  return {
    selected: pairs.slice(0, maxCandidates),
    hasMore: pairs.length > maxCandidates,
  };
}
