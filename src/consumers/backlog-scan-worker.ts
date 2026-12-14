import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { Queue, type AsyncEvent } from '@forge/events';
import { runMigrations } from '../db/sql-migrations';
import { FaultlineRepository, type ScanJobRow } from '../db/faultline-repository';
import { type AnalyzeIssueJob, pushAnalyzeJobs } from '../triggers/jira-issue-events';
import { validateProjectKeys } from '../jira/jira-permission-guard';

export interface ScanBacklogJob {
  [key: string]: unknown;
  jobId: string;
  projectKeys: string[];
  nextPageToken?: string;
  processedCount: number;
}

const scanQueue = new Queue<ScanBacklogJob>({ key: 'scan-backlog' });

export async function startBacklogScan(params: {
  repo: FaultlineRepository;
  projectKeys: readonly string[];
  pushScanJob?: (job: ScanBacklogJob) => Promise<void>;
}): Promise<{ started: boolean; job: ScanJobRow; message: string }> {
  const existing = await params.repo.getRunningScanJob();
  if (existing) {
    return {
      started: false,
      job: existing,
      message: 'A backlog scan is already running.',
    };
  }

  const projects = [...new Set(params.projectKeys)].filter((p) => p.length > 0);
  if (projects.length === 0) {
    throw new Error('Enable at least one project before scanning.');
  }

  const jobId = randomUUID();
  const label = projects.join(',');
  await params.repo.createScanJob(jobId, label);

  const pushFn =
    params.pushScanJob ??
    (async (job: ScanBacklogJob) => {
      await scanQueue.push({
        body: job,
        concurrency: { key: 'scan-backlog-single', limit: 1 },
      });
    });

  await pushFn({
    jobId,
    projectKeys: projects,
    processedCount: 0,
  });

  const created = await params.repo.getLatestScanJob();
  return {
    started: true,
    job: created ?? {
      id: jobId,
      project_key: label,
      status: 'running',
      total_issues: 0,
      processed_issues: 0,
      updated_at: Date.now(),
    },
    message: `Started backlog scan for ${label}.`,
  };
}

export async function processScanPage(
  job: ScanBacklogJob,
  deps: {
    repo: FaultlineRepository;
    searchPage: (params: {
      jql: string;
      nextPageToken?: string;
      maxResults: number;
    }) => Promise<{ issueIds: string[]; nextPageToken?: string }>;
    pushAnalyze: (jobs: readonly AnalyzeIssueJob[]) => Promise<void>;
    pushNextPage: (nextJob: ScanBacklogJob) => Promise<void>;
  },
): Promise<void> {
  const safeProjects = validateProjectKeys(job.projectKeys);
  const jql = `project in (${safeProjects.join(',')}) AND statusCategory != Done ORDER BY updated DESC`;
  const page = await deps.searchPage({
    jql,
    nextPageToken: job.nextPageToken,
    maxResults: 20,
  });

  if (page.issueIds.length > 0) {
    await deps.pushAnalyze(
      page.issueIds.map((issueId) => ({
        kind: 'upsert',
        issueId,
        eventType: 'faultline:backlog:scan',
      })),
    );
  }

  const newProcessed = job.processedCount + page.issueIds.length;
  if (page.nextPageToken) {
    await deps.repo.updateScanJob({
      id: job.jobId,
      status: 'running',
      totalIssues: newProcessed,
      processedIssues: newProcessed,
    });
    await deps.pushNextPage({
      jobId: job.jobId,
      projectKeys: job.projectKeys,
      nextPageToken: page.nextPageToken,
      processedCount: newProcessed,
    });
  } else {
    await deps.repo.updateScanJob({
      id: job.jobId,
      status: 'completed',
      totalIssues: newProcessed,
      processedIssues: newProcessed,
    });
  }
}

export async function run(event: AsyncEvent<ScanBacklogJob>): Promise<void> {
  await runMigrations();
  const repo = new FaultlineRepository();

  try {
    await processScanPage(event.body, {
      repo,
      searchPage: async ({ jql, nextPageToken, maxResults }) => {
        const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            jql,
            maxResults,
            fields: ['key'],
            ...(nextPageToken ? { nextPageToken } : {}),
          }),
        });
        if (!res.ok) {
          throw new Error(`Backlog search failed with HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          issues?: Array<{ id?: unknown }>;
          nextPageToken?: unknown;
        };
        const issueIds = (data.issues ?? [])
          .map((item) => item.id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        return {
          issueIds,
          nextPageToken:
            typeof data.nextPageToken === 'string' && data.nextPageToken.length > 0
              ? data.nextPageToken
              : undefined,
        };
      },
      pushAnalyze: pushAnalyzeJobs,
      pushNextPage: async (nextJob) => {
        await scanQueue.push({
          body: nextJob,
          concurrency: { key: 'scan-backlog-single', limit: 1 },
        });
      },
    });
  } catch (err) {
    await repo.updateScanJob({
      id: event.body.jobId,
      status: 'failed',
      totalIssues: event.body.processedCount,
      processedIssues: event.body.processedCount,
    });
    console.error(`faultline scan failed jobId=${event.body.jobId}`);
    throw err;
  }
}
