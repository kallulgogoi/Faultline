import { Queue } from '@forge/events';
import { runMigrations } from '../db/sql-migrations';
import { FaultlineRepository } from '../db/faultline-repository';

export interface IssueTriggerEvent {
  eventType?: string;
  issue?: {
    id?: string;
    key?: string;
    fields?: {
      project?: {
        key?: string;
      };
    };
  };
}

export interface AnalyzeIssueJob {
  [key: string]: unknown;
  kind: 'upsert' | 'deleted';
  issueId: string;
  eventType: string;
}

const analyzeQueue = new Queue<AnalyzeIssueJob>({ key: 'analyze-issue' });

export async function pushAnalyzeJobs(
  jobs: readonly AnalyzeIssueJob[],
): Promise<void> {
  for (let i = 0; i < jobs.length; i += 50) {
    const batch = jobs.slice(i, i + 50).map((job) => ({
      body: job,
      concurrency: { key: 'analyze-issue-ai', limit: 1 },
    }));
    await analyzeQueue.push(batch);
  }
}

export async function handleIssueTrigger(
  event: IssueTriggerEvent,
  pushJob: (job: AnalyzeIssueJob) => Promise<void> = async (job) => {
    await pushAnalyzeJobs([job]);
  },
  getEnabledProjects: () => Promise<readonly string[]> = async () => {
    await runMigrations();
    const settings = await new FaultlineRepository().getSettings();
    return settings.enabledProjects;
  },
): Promise<void> {
  const issueId = event.issue?.id;
  if (!issueId) {
    return;
  }

  const eventType = event.eventType ?? 'avi:jira:updated:issue';
  const kind: AnalyzeIssueJob['kind'] =
    eventType === 'avi:jira:deleted:issue' ? 'deleted' : 'upsert';

  const projectKey = event.issue?.fields?.project?.key?.toUpperCase();
  if (kind === 'upsert' && projectKey) {
    const enabledProjects = await getEnabledProjects();
    if (!enabledProjects.includes(projectKey)) {
      console.log(`faultline skip disabled project issueId=${issueId}`);
      return;
    }
  }

  await pushJob({ kind, issueId, eventType });
  console.log(`faultline queued kind=${kind} issueId=${issueId}`);
}

export async function run(event: IssueTriggerEvent): Promise<void> {
  await handleIssueTrigger(event);
}
