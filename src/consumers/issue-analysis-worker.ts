import { InvocationError, InvocationErrorCode, type AsyncEvent } from '@forge/events';
import { AnalyzerError } from '../core/contracts';
import { runMigrations } from '../db/sql-migrations';
import { FaultlineRepository } from '../db/faultline-repository';
import {
  fetchIssueForAnalysis,
  JiraFetchError,
} from '../jira/jira-issue-reader';
import { getAnalyzer } from '../llm/index';
import { type AnalyzeIssueJob } from '../triggers/jira-issue-events';
import { processIssueJob } from './stage1-2-extract-and-match';

export async function run(event: AsyncEvent<AnalyzeIssueJob>): Promise<void | InvocationError> {
  await runMigrations();

  const repo = new FaultlineRepository();
  const analyzer = getAnalyzer();
  const settings = await repo.getSettings();

  try {
    await processIssueJob(event.body, {
      repo,
      analyzer,
      fetchIssue: fetchIssueForAnalysis,
      getEnabledProjects: () => settings.enabledProjects,
      dailyBudget: settings.dailyTokenBudget,
    });
  } catch (err) {
    if (err instanceof AnalyzerError && err.retryable) {
      console.error(`faultline retryable analyzer error code=${err.code}`);
      return new InvocationError({
        retryAfter: 30,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { code: err.code },
      });
    }
    if (err instanceof JiraFetchError && err.retryable) {
      console.error(`faultline retryable jira error status=${err.status}`);
      return new InvocationError({
        retryAfter: 30,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { status: err.status },
      });
    }
    const code = err instanceof AnalyzerError ? err.code : 'PIPELINE_ERROR';
    console.error(`faultline consumer failed code=${code}`);
    throw err;
  }
}
