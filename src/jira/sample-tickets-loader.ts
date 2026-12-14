import api, { route } from '@forge/api';
import { type AnalyzeIssueJob, pushAnalyzeJobs } from '../triggers/jira-issue-events';
import { type JiraRequester, validateProjectKeys } from './jira-permission-guard';

export interface SampleTicketSpec {
  readonly summary: string;
  readonly description: string;
}

export const SAMPLE_TICKETS: readonly SampleTicketSpec[] = [
  {
    summary: '[Faultline Sample] Move Customer API to plan IDs',
    description:
      'Replace the `tier` string in the Customer API response with a numeric `plan_id`.',
  },
  {
    summary: '[Faultline Sample] Gold badge on profile',
    description:
      "Show a gold badge on the profile screen when the customer's tier is `gold`.",
  },
  {
    summary: '[Faultline Sample] Billing export uses plan IDs',
    description:
      'Read numeric `plan_id` in billing export for finance reports.',
  },
  {
    summary: '[Faultline Sample] Support sidebar tier label',
    description: 'Display customer tier in support sidebar for agents.',
  },
];

function textToAdfDoc(text: string): Record<string, unknown> {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text }],
      },
    ],
  };
}

export async function loadSampleTickets(params: {
  projectKey: string;
  requestAsUser?: JiraRequester;
  pushJobs?: (jobs: readonly AnalyzeIssueJob[]) => Promise<void>;
}): Promise<{ createdKeys: string[]; skippedExisting: number }> {
  const [projectKey] = validateProjectKeys([params.projectKey]);
  if (!projectKey) {
    throw new Error('Project key is required');
  }

  const requestAsUser =
    params.requestAsUser ??
    ((url, init) => api.asUser().requestJira(url, init));
  const pushJobs = params.pushJobs ?? pushAnalyzeJobs;

  // Check existing sample tickets so running twice makes no copies.
  const searchRes = await requestAsUser(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jql: `project = ${projectKey} AND summary ~ "Faultline Sample"`,
      maxResults: 20,
      fields: ['summary'],
    }),
  });

  const existingSummaries = new Set<string>();
  const existingIds: string[] = [];
  if (searchRes.ok) {
    const searchJson = (await searchRes.json()) as {
      issues?: Array<{ id?: unknown; fields?: { summary?: unknown } }>;
    };
    for (const issue of searchJson.issues ?? []) {
      if (typeof issue.fields?.summary === 'string') {
        existingSummaries.add(issue.fields.summary.trim());
      }
      if (typeof issue.id === 'string' && issue.id.length > 0) {
        existingIds.push(issue.id);
      }
    }
  }

  const createdKeys: string[] = [];
  const createdIds: string[] = [];
  let skippedExisting = 0;

  for (const spec of SAMPLE_TICKETS) {
    if (existingSummaries.has(spec.summary)) {
      skippedExisting += 1;
      continue;
    }

    const createRes = await requestAsUser(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          summary: spec.summary,
          description: textToAdfDoc(spec.description),
          issuetype: { name: 'Task' },
        },
      }),
    });

    if (!createRes.ok) {
      throw new Error(`Failed to create sample issue (HTTP ${createRes.status})`);
    }
    const created = (await createRes.json()) as { id?: unknown; key?: unknown };
    if (typeof created.key === 'string') {
      createdKeys.push(created.key);
    }
    if (typeof created.id === 'string' && created.id.length > 0) {
      createdIds.push(created.id);
    }
  }

  // Queue directly because ignoreSelf skips events caused by our app.
  const toQueue = [...new Set([...createdIds, ...existingIds])];
  if (toQueue.length > 0) {
    await pushJobs(
      toQueue.map((issueId) => ({
        kind: 'upsert',
        issueId,
        eventType: 'faultline:sample:load',
      })),
    );
  }

  return { createdKeys, skippedExisting };
}
