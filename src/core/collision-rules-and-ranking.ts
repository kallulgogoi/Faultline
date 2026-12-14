import { type CollisionVerdict, type Operation } from './contracts';

export interface RuleDecision {
  readonly sendToAi: boolean;
  readonly defaultVerdict?: CollisionVerdict;
  readonly hint: string;
}

function pairKey(opA: Operation, opB: Operation): string {
  return opA <= opB ? `${opA}|${opB}` : `${opB}|${opA}`;
}

const RULE_TABLE = new Map<string, RuleDecision>([
  [
    pairKey('depend_on', 'depend_on'),
    { sendToAi: false, defaultVerdict: 'benign_overlap', hint: 'benign' },
  ],
  [pairKey('remove', 'depend_on'), { sendToAi: true, hint: 'likely_conflict' }],
  [pairKey('remove', 'change'), { sendToAi: true, hint: 'likely_conflict' }],
  [pairKey('rename', 'depend_on'), { sendToAi: true, hint: 'likely_conflict' }],
  [pairKey('rename', 'change'), { sendToAi: true, hint: 'likely_conflict' }],
  [pairKey('change', 'depend_on'), { sendToAi: true, hint: 'conflict_or_ordering' }],
  [pairKey('add', 'depend_on'), { sendToAi: true, hint: 'likely_ordering' }],
  [pairKey('add', 'add'), { sendToAi: true, hint: 'possible_duplicate' }],
  [pairKey('change', 'change'), { sendToAi: true, hint: 'conflict_or_benign' }],
  [pairKey('remove', 'remove'), { sendToAi: true, hint: 'likely_duplicate' }],
  [pairKey('add', 'change'), { sendToAi: true, hint: 'no_default' }],
  [pairKey('add', 'remove'), { sendToAi: true, hint: 'no_default' }],
  [pairKey('add', 'rename'), { sendToAi: true, hint: 'no_default' }],
]);

export function evaluateOperationPair(opA: Operation, opB: Operation): RuleDecision {
  return (
    RULE_TABLE.get(pairKey(opA, opB)) ?? {
      sendToAi: true,
      hint: 'unlisted_pair',
    }
  );
}

const RISK_SCORE_TABLE = new Map<string, number>([
  [pairKey('depend_on', 'depend_on'), 0],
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
}

export interface RankedCandidateResult<T extends CandidateMatch> {
  readonly selected: readonly T[];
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

export function rankCandidates<T extends CandidateMatch>(
  candidates: readonly T[],
  maxCandidates = 10,
): RankedCandidateResult<T> {
  const filtered = candidates.filter(
    (c) => evaluateOperationPair(c.opSelf, c.opOther).sendToAi,
  );

  const sorted = [...filtered].sort((left, right) => {
    const scoreDiff =
      operationRiskScore(right.opSelf, right.opOther) -
      operationRiskScore(left.opSelf, left.opOther);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    const idCmp = compareIssueIds(left.otherIssueId, right.otherIssueId);
    if (idCmp !== 0) {
      return idCmp;
    }
    return left.sharedEntity.localeCompare(right.sharedEntity);
  });

  if (sorted.length <= maxCandidates) {
    return { selected: sorted, hasMore: false };
  }
  return {
    selected: sorted.slice(0, maxCandidates),
    hasMore: true,
  };
}
