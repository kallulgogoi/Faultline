import {
  AnalyzerError,
  type Analyzer,
  type AnalyzerTicketInput,
  type FootprintEntry,
} from '../core/contracts';
import { resolveEntityAlias } from '../core/entity-normalizer';
import { computeContentHash } from '../core/content-hash';
import {
  type CandidateMatch,
  type RankedCandidatePair,
  rankCandidates,
} from '../core/collision-rules-and-ranking';
import {
  type CandidateFootprintRow,
  type FaultlineRepository,
} from '../db/faultline-repository';
import { type JiraIssueSnapshot } from '../jira/jira-issue-reader';
import { type AnalyzeIssueJob } from '../triggers/jira-issue-events';
import {
  ensureDailyBudget,
  getDailyTokenBudgetFromEnv,
  runStage34Classification,
  withTransientRetry,
} from './stage3-4-classify-and-verify';

export interface RankedCandidate extends CandidateMatch {
  readonly selfEntry: FootprintEntry;
  readonly otherRow: CandidateFootprintRow;
}

export type ShortlistedCandidatePair = RankedCandidatePair<RankedCandidate>;

export interface PipelineDeps {
  readonly repo: FaultlineRepository;
  readonly analyzer: Analyzer;
  readonly fetchIssue: (issueId: string) => Promise<JiraIssueSnapshot | null>;
  readonly getEnabledProjects: () => readonly string[];
  readonly maxCandidates?: number;
  readonly dailyBudget?: number;
  readonly runStage34?: boolean;
  readonly onCandidates?: (params: {
    selfTicket: AnalyzerTicketInput;
    selfHash: string;
    candidates: readonly ShortlistedCandidatePair[];
    hasMore: boolean;
  }) => Promise<void>;
}

export interface PipelineOutcome {
  readonly action:
    | 'deleted'
    | 'disabled_project'
    | 'closed'
    | 'unchanged'
    | 'analyzed';
  readonly candidateCount: number;
  readonly hasMoreCandidates: boolean;
}

export function todayUtcDate(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export async function processIssueJob(
  job: AnalyzeIssueJob,
  deps: PipelineDeps,
  nowMs = Date.now(),
): Promise<PipelineOutcome> {
  const { repo, analyzer } = deps;

  if (job.kind === 'deleted') {
    await repo.deleteIssueData(job.issueId);
    console.log(`faultline deleted issueId=${job.issueId}`);
    return { action: 'deleted', candidateCount: 0, hasMoreCandidates: false };
  }

  const issue = await deps.fetchIssue(job.issueId);
  if (!issue) {
    await repo.deleteIssueData(job.issueId);
    console.log(`faultline missing issue deleted issueId=${job.issueId}`);
    return { action: 'deleted', candidateCount: 0, hasMoreCandidates: false };
  }

  const enabledProjects = deps.getEnabledProjects();
  if (!enabledProjects.includes(issue.projectKey)) {
    console.log(`faultline disabled project issueId=${issue.issueId}`);
    return {
      action: 'disabled_project',
      candidateCount: 0,
      hasMoreCandidates: false,
    };
  }

  const existing = await repo.getIssueState(issue.issueId);
  const wasClosed = existing !== null && !existing.is_open;

  if (!issue.isOpen) {
    if (existing) {
      await repo.updateIssueOpenState(issue.issueId, false, nowMs);
    }
    console.log(`faultline closed issueId=${issue.issueId}`);
    return { action: 'closed', candidateCount: 0, hasMoreCandidates: false };
  }

  const contentHash = computeContentHash(issue.summary, issue.descriptionText);
  const textUnchanged =
    existing !== null && existing.content_hash === contentHash;
  const retryFromStoredFootprints =
    textUnchanged &&
    existing !== null &&
    ['checking', 'error', 'budget_exceeded'].includes(existing.analysis_status);

  if (
    textUnchanged &&
    !wasClosed &&
    !retryFromStoredFootprints &&
    existing !== null &&
    ['analyzed', 'insufficient_detail'].includes(existing.analysis_status)
  ) {
    console.log(`faultline unchanged issueId=${issue.issueId}`);
    return { action: 'unchanged', candidateCount: 0, hasMoreCandidates: false };
  }

  if (existing && existing.content_hash !== contentHash) {
    await repo.markCollisionsStaleForIssue(issue.issueId, nowMs);
  }

  const ticketInput: AnalyzerTicketInput = {
    issueId: issue.issueId,
    issueKey: issue.issueKey,
    summary: issue.summary,
    description: issue.descriptionText,
  };

  let normalizedEntries: FootprintEntry[];
  try {
    if ((textUnchanged && wasClosed) || retryFromStoredFootprints) {
      if (wasClosed) {
        await repo.updateIssueOpenState(issue.issueId, true, nowMs);
      }
      const currentRows = await repo.getCurrentFootprints(issue.issueId);
      normalizedEntries = currentRows.map((row) => ({
        entity: row.entity_key,
        entityType: row.entity_type,
        operation: row.operation,
        assumption: row.assumption,
        quote: row.quote,
      }));
    } else {
      const [knownEntities, aliases] = await Promise.all([
        repo.listKnownEntities(100),
        repo.getAliases(),
      ]);
      const usageDate = todayUtcDate(nowMs);
      const budget = deps.dailyBudget ?? getDailyTokenBudgetFromEnv();
      const estimatedExtractionTokens = Math.ceil(
        (2500 + ticketInput.summary.length + ticketInput.description.length +
          knownEntities.slice(0, 50).join(',').length) /
          3,
      ) + 1500;
      await ensureDailyBudget(repo, usageDate, budget, estimatedExtractionTokens * 2);

      let extractionAttempts = 0;
      let extracted: Awaited<ReturnType<Analyzer['extract']>>;
      try {
        extracted = await withTransientRetry(() => {
          extractionAttempts += 1;
          return analyzer.extract(ticketInput, knownEntities);
        });
      } catch (err) {
        if (extractionAttempts > 0) {
          await repo.addDailyUsage(usageDate, {
            inputTokens: extractionAttempts * estimatedExtractionTokens,
            outputTokens: 0,
          });
        }
        throw err;
      }
      await repo.addDailyUsage(usageDate, {
        inputTokens: extracted.usage.inputTokens +
          Math.max(0, extractionAttempts - 1) * estimatedExtractionTokens,
        outputTokens: extracted.usage.outputTokens,
      });

      normalizedEntries = extracted.entries.map((entry) => ({
        ...entry,
        entity: resolveEntityAlias(entry.entity, aliases),
      }));

      // Persist validated footprints before matching; keep status as checking until Stage 3/4 completes.
      await repo.saveFootprintVersioned({
        issueId: issue.issueId,
        issueKey: issue.issueKey,
        projectKey: issue.projectKey,
        summary: issue.summary,
        descriptionText: issue.descriptionText,
        contentHash,
        isOpen: true,
        analysisStatus: normalizedEntries.length === 0 ? 'insufficient_detail' : 'checking',
        entries: normalizedEntries,
        nowMs,
      });
    }

    const entityKeys = [...new Set(normalizedEntries.map((e) => e.entity))];
    const rawCandidates = await repo.findCandidateFootprints({
      excludeIssueId: issue.issueId,
      entityKeys,
      enabledProjects,
    });

    const selfByEntity = new Map<string, FootprintEntry[]>();
    for (const entry of normalizedEntries) {
      const list = selfByEntity.get(entry.entity) ?? [];
      list.push(entry);
      selfByEntity.set(entry.entity, list);
    }

    const matchList: RankedCandidate[] = [];
    for (const otherRow of rawCandidates) {
      const selfMatches = selfByEntity.get(otherRow.entity_key) ?? [];
      for (const selfEntry of selfMatches) {
        matchList.push({
          otherIssueId: String(otherRow.issue_id),
          sharedEntity: otherRow.entity_key,
          opSelf: selfEntry.operation,
          opOther: otherRow.operation,
          assumptionSelf: selfEntry.assumption,
          assumptionOther: otherRow.assumption,
          entityTypeSelf: selfEntry.entityType,
          entityTypeOther: otherRow.entity_type,
          selfEntry,
          otherRow,
        });
      }
    }

    const ranked = rankCandidates(matchList, deps.maxCandidates ?? 10);
    if (deps.runStage34 !== false) {
      await runStage34Classification({
        repo,
        analyzer,
        selfTicket: ticketInput,
        selfHash: contentHash,
        selfFootprints: normalizedEntries,
        candidates: ranked.selected,
        usageDate: todayUtcDate(nowMs),
        dailyBudget: deps.dailyBudget ?? getDailyTokenBudgetFromEnv(),
        nowMs,
      });
    }
    if (deps.onCandidates) {
      await deps.onCandidates({
        selfTicket: ticketInput,
        selfHash: contentHash,
        candidates: ranked.selected,
        hasMore: ranked.hasMore,
      });
    }

    await repo.updateIssueStatus(
      issue.issueId,
      normalizedEntries.length === 0 ? 'insufficient_detail' : 'analyzed',
      nowMs,
    );

    console.log(
      `faultline analyzed issueId=${issue.issueId} candidates=${ranked.selected.length}`,
    );
    return {
      action: 'analyzed',
      candidateCount: ranked.selected.length,
      hasMoreCandidates: ranked.hasMore,
    };
  } catch (err) {
    const analysisStatus =
      err instanceof AnalyzerError && err.code === 'BUDGET_EXCEEDED'
        ? 'budget_exceeded'
        : 'error';
    try {
      await repo.recordAnalysisFailure({
        issueId: issue.issueId,
        issueKey: issue.issueKey,
        projectKey: issue.projectKey,
        summary: issue.summary,
        descriptionText: issue.descriptionText,
        analysisStatus,
        nowMs,
      });
    } catch (recordError) {
      console.error('faultline failed to persist analysis failure status', recordError);
    }
    throw err;
  }

}
