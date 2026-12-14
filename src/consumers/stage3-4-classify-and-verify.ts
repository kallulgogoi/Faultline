import {
  type Analyzer,
  AnalyzerError,
  type AnalyzerTicketInput,
  buildTicketSearchText,
  type ClassifySide,
  verifyQuoteInText,
} from '../core/contracts';
import { canonicalPair } from '../core/collision-rules-and-ranking';
import { type FaultlineRepository } from '../db/faultline-repository';
import { type RankedCandidate } from './stage1-2-extract-and-match';

export const DEFAULT_DAILY_TOKEN_BUDGET = 100_000;

export function getDailyTokenBudgetFromEnv(
  raw: string | undefined = process.env.DAILY_TOKEN_BUDGET,
): number {
  if (!raw) {
    return DEFAULT_DAILY_TOKEN_BUDGET;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_DAILY_TOKEN_BUDGET;
  }
  return Math.floor(parsed);
}

export async function ensureDailyBudget(
  repo: FaultlineRepository,
  usageDate: string,
  budget: number,
): Promise<void> {
  const row = await repo.getDailyUsage(usageDate);
  if (!row) {
    return;
  }
  const used = Number(row.input_tokens) + Number(row.output_tokens);
  if (used >= budget) {
    throw new AnalyzerError(
      'Daily token budget exceeded',
      'BUDGET_EXCEEDED',
      false,
    );
  }
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 2,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof AnalyzerError &&
        err.retryable &&
        attempt < maxAttempts
      ) {
        continue;
      }
      throw err;
    }
  }
}

export function selectRiskiestPerPair(
  candidates: readonly RankedCandidate[],
): RankedCandidate[] {
  const seenIssues = new Set<string>();
  const uniquePairs: RankedCandidate[] = [];
  for (const candidate of candidates) {
    if (seenIssues.has(candidate.otherIssueId)) {
      continue;
    }
    seenIssues.add(candidate.otherIssueId);
    uniquePairs.push(candidate);
  }
  return uniquePairs;
}

export interface Stage34Params {
  readonly repo: FaultlineRepository;
  readonly analyzer: Analyzer;
  readonly selfTicket: AnalyzerTicketInput;
  readonly selfHash: string;
  readonly candidates: readonly RankedCandidate[];
  readonly usageDate: string;
  readonly dailyBudget: number;
  readonly nowMs?: number;
}

export async function runStage34Classification(
  params: Stage34Params,
): Promise<{ classified: number; skipped: number }> {
  const { repo, analyzer, selfTicket, selfHash, usageDate, dailyBudget } = params;
  const nowMs = params.nowMs ?? Date.now();
  const perPair = selectRiskiestPerPair(params.candidates);

  let classified = 0;
  let skipped = 0;

  for (const match of perPair) {
    const otherRow = match.otherRow;
    const otherId = String(otherRow.issue_id);
    const pair = canonicalPair(selfTicket.issueId, otherId);

    const selfSide: ClassifySide = {
      ...selfTicket,
      footprint: match.selfEntry,
    };
    const otherSide: ClassifySide = {
      issueId: otherId,
      issueKey: otherRow.issue_key,
      summary: otherRow.summary,
      description: otherRow.description_text,
      footprint: {
        entity: otherRow.entity_key,
        entityType: otherRow.entity_type,
        operation: otherRow.operation,
        assumption: otherRow.assumption,
        quote: otherRow.quote,
      },
    };

    const sideA = pair.swapped ? otherSide : selfSide;
    const sideB = pair.swapped ? selfSide : otherSide;
    const hashA = pair.swapped ? otherRow.content_hash : selfHash;
    const hashB = pair.swapped ? selfHash : otherRow.content_hash;

    const existing = await repo.getCollisionForPair(pair.issueA, pair.issueB);
    if (
      existing !== null &&
      existing.hash_a === hashA &&
      existing.hash_b === hashB &&
      (existing.state === 'dismissed' || existing.state === 'active')
    ) {
      skipped += 1;
      continue;
    }

    await ensureDailyBudget(repo, usageDate, dailyBudget);

    const verdict = await withTransientRetry(() =>
      analyzer.classify(sideA, sideB, match.sharedEntity),
    );
    await repo.addDailyUsage(usageDate, verdict.usage);

    // Stage 4 quote verification against current ticket text.
    const textA = buildTicketSearchText(sideA.summary, sideA.description);
    const textB = buildTicketSearchText(sideB.summary, sideB.description);
    if (
      !verifyQuoteInText(verdict.quoteA, textA) ||
      !verifyQuoteInText(verdict.quoteB, textB)
    ) {
      console.error(
        `faultline quote verification failed issueA=${pair.issueA} issueB=${pair.issueB}`,
      );
      skipped += 1;
      continue;
    }

    await repo.upsertCollision({
      issueA: pair.issueA,
      issueB: pair.issueB,
      entityKey: match.sharedEntity,
      verdict: verdict.verdict,
      direction: verdict.direction,
      suggestedOrder: verdict.suggestedOrder,
      reason: verdict.reason,
      confidence: verdict.confidence,
      quoteA: verdict.quoteA,
      quoteB: verdict.quoteB,
      hashA,
      hashB,
      state: 'active',
      nowMs,
    });
    classified += 1;
  }

  return { classified, skipped };
}
