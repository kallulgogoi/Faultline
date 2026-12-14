import api, { route } from '@forge/api';
import { adfToText } from '../core/adf-to-text';

export interface JiraIssueSnapshot {
  readonly issueId: string;
  readonly issueKey: string;
  readonly projectKey: string;
  readonly summary: string;
  readonly descriptionText: string;
  readonly isOpen: boolean;
}

export class JiraFetchError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'JiraFetchError';
    this.status = status;
    this.retryable = status === 429 || status >= 500;
  }
}

interface RawJiraIssue {
  id?: unknown;
  key?: unknown;
  fields?: {
    summary?: unknown;
    description?: unknown;
    status?: {
      statusCategory?: {
        key?: unknown;
      };
    };
    project?: {
      key?: unknown;
    };
  };
}

export async function fetchIssueForAnalysis(
  issueId: string,
): Promise<JiraIssueSnapshot | null> {
  const response = await api
    .asApp()
    .requestJira(
      route`/rest/api/3/issue/${issueId}?fields=summary,description,status,project`,
    );

  if (response.status === 404 || response.status === 410) {
    return null;
  }
  if (!response.ok) {
    throw new JiraFetchError(
      response.status,
      `Jira issue fetch failed with status ${response.status}`,
    );
  }

  const raw = (await response.json()) as RawJiraIssue;
  const fields = raw.fields;
  const issueKey = typeof raw.key === 'string' ? raw.key : issueId;
  const projectKey =
    typeof fields?.project?.key === 'string'
      ? fields.project.key.toUpperCase()
      : '';
  const summary = typeof fields?.summary === 'string' ? fields.summary.trim() : '';
  const descriptionText = adfToText(fields?.description);
  const statusCategoryKey =
    typeof fields?.status?.statusCategory?.key === 'string'
      ? fields.status.statusCategory.key.toLowerCase()
      : 'new';

  return {
    issueId,
    issueKey,
    projectKey,
    summary,
    descriptionText,
    isOpen: statusCategoryKey !== 'done',
  };
}
