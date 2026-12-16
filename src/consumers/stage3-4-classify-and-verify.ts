import {
  type Analyzer,
  AnalyzerError,
  type AnalyzerTicketInput,
  buildTicketSearchText,
  type ClassifySide,
  type FootprintEntry,
  type SharedEntityMatch,
  verifyQuoteInText,
} from '../core/contracts';
import { canonicalPair } from '../core/collision-rules-and-ranking';
import { type FaultlineRepository } from '../db/faultline-repository';
import { type ShortlistedCandidatePair } from './stage1-2-extract-and-match';

export const DEFAULT_DAILY_TOKEN_BUDGET = 100_000;
const CLASSIFICATION_PROMPT_OVERHEAD_CHARS = 3000;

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
  estimatedNextCallTokens = 0,
): Promise<void> {
  const row = await repo.getDailyUsage(usageDate);
  const used = row
    ? Number(row.input_tokens) + Number(row.output_tokens)
    : 0;
  const estimate = Math.max(0, Math.ceil(estimatedNextCallTokens));
  if (used + estimate > budget) {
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

export interface Stage34Params {
  readonly repo: FaultlineRepository;
  readonly analyzer: Analyzer;
  readonly selfTicket: AnalyzerTicketInput;
  readonly selfHash: string;
  readonly selfFootprints?: readonly FootprintEntry[];
  readonly candidates: readonly ShortlistedCandidatePair[];
  readonly usageDate: string;
  readonly dailyBudget: number;
  readonly nowMs?: number;
}

export async function runStage34Classification(
  params: Stage34Params,
): Promise<{ classified: number; skipped: number }> {
  const { repo, analyzer, selfTicket, selfHash, usageDate, dailyBudget } = params;
  const nowMs = params.nowMs ?? Date.now();
  const candidatePairs = params.candidates;

  let classified = 0;
  let skipped = 0;

  for (const candidatePair of candidatePairs) {
    // The shortlisted pair carries every matching footprint relationship.
    // The classifier receives the complete set in one LLM request.
    const match = candidatePair.matches[0];
    if (!match) continue;
    const otherRow = match.otherRow;
    const otherId = String(otherRow.issue_id);
    const pair = canonicalPair(selfTicket.issueId, otherId);

    const otherTicket = {
      issueId: otherId,
      issueKey: otherRow.issue_key,
      summary: otherRow.summary,
      description: otherRow.description_text,
    };
    const storedOtherFootprints = await repo.getCurrentFootprints(otherId);
    const otherFootprints: FootprintEntry[] = storedOtherFootprints.map((row) => ({
      entity: row.entity_key,
      entityType: row.entity_type,
      operation: row.operation,
      assumption: row.assumption,
      quote: row.quote,
    }));
    const selfFootprints = params.selfFootprints ?? candidatePair.matches.map((item) => item.selfEntry);
    const matchedOtherFootprints = candidatePair.matches.map((item) => ({
      entity: item.otherRow.entity_key,
      entityType: item.otherRow.entity_type,
      operation: item.otherRow.operation,
      assumption: item.otherRow.assumption,
      quote: item.otherRow.quote,
    }));
    const allOtherFootprints = otherFootprints.length > 0 ? otherFootprints : matchedOtherFootprints;
    const sharedEntities: SharedEntityMatch[] = candidatePair.matches.map((relationship) => {
      const otherFootprint: FootprintEntry = {
        entity: relationship.otherRow.entity_key,
        entityType: relationship.otherRow.entity_type,
        operation: relationship.otherRow.operation,
        assumption: relationship.otherRow.assumption,
        quote: relationship.otherRow.quote,
      };
      return {
        entity: relationship.sharedEntity,
        footprintA: pair.swapped ? otherFootprint : relationship.selfEntry,
        footprintB: pair.swapped ? relationship.selfEntry : otherFootprint,
      };
    });
    const sideA: ClassifySide = pair.swapped
      ? {
          ...otherTicket,
          footprints: allOtherFootprints,
        }
      : {
          ...selfTicket,
          footprints: selfFootprints,
        };
    const sideB: ClassifySide = pair.swapped
      ? {
          ...selfTicket,
          footprints: selfFootprints,
        }
      : {
          ...otherTicket,
          footprints: allOtherFootprints,
        };
    const hashA = pair.swapped ? otherRow.content_hash : selfHash;
    const hashB = pair.swapped ? selfHash : otherRow.content_hash;

    const existing = await repo.getCollisionForPair(pair.issueA, pair.issueB);
    if (
      existing !== null &&
      existing.hash_a === hashA &&
      existing.hash_b === hashB &&
      (existing.state === 'dismissed' ||
        (existing.state === 'active' && Boolean(existing.shared_entities_json)))
    ) {
      skipped += 1;
      continue;
    }

    const estimatedTokens = Math.ceil(
      (CLASSIFICATION_PROMPT_OVERHEAD_CHARS +
        JSON.stringify({ sideA, sideB, sharedEntities }).length) /
        3,
    ) + 1000;
    await ensureDailyBudget(repo, usageDate, dailyBudget, estimatedTokens * 2);

    let classificationAttempts = 0;
    let verdict: Awaited<ReturnType<Analyzer['classify']>>;
    try {
      verdict = await withTransientRetry(() => {
        classificationAttempts += 1;
        return analyzer.classify(sideA, sideB, sharedEntities);
      });
    } catch (err) {
      if (classificationAttempts > 0) {
        await repo.addDailyUsage(usageDate, {
          inputTokens: classificationAttempts * estimatedTokens,
          outputTokens: 0,
        });
      }
      throw err;
    }
    await repo.addDailyUsage(usageDate, {
      inputTokens: verdict.usage.inputTokens +
        Math.max(0, classificationAttempts - 1) * estimatedTokens,
      outputTokens: verdict.usage.outputTokens,
    });

    // Stage 4 quote verification against current ticket text.
    const textA = buildTicketSearchText(sideA.summary, sideA.description);
    const textB = buildTicketSearchText(sideB.summary, sideB.description);
    const supportsPrimaryRelationship = sharedEntities.some(
      (relationship) =>
        relationship.entity === verdict.primaryEntity &&
        verifyQuoteInText(verdict.quoteA, relationship.footprintA.quote) &&
        verifyQuoteInText(verdict.quoteB, relationship.footprintB.quote),
    );
    if (
      !supportsPrimaryRelationship ||
      !verifyQuoteInText(verdict.quoteA, textA) ||
      !verifyQuoteInText(verdict.quoteB, textB)
    ) {
      throw new AnalyzerError(
        `Classifier evidence failed verification for ${pair.issueA} and ${pair.issueB}`,
        'INVALID_OUTPUT',
        false,
      );
    }

    await repo.upsertCollision({
      issueA: pair.issueA,
      issueB: pair.issueB,
      entityKey: verdict.primaryEntity,
      verdict: verdict.verdict,
      direction: verdict.direction,
      suggestedOrder: verdict.suggestedOrder,
      reason: verdict.reason,
      confidence: verdict.confidence,
      quoteA: verdict.quoteA,
      quoteB: verdict.quoteB,
      sharedEntities,
      hashA,
      hashB,
      state: 'active',
      nowMs,
    });
    classified += 1;
  }

  return { classified, skipped };
}
