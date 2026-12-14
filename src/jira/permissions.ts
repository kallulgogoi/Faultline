import api, { route, type Route } from '@forge/api';

export type JiraRequester = (
  url: Route,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export type JiraPermissionKey =
  | 'ADMINISTER'
  | 'ADMINISTER_PROJECTS'
  | 'BROWSE_PROJECTS'
  | 'EDIT_ISSUES'
  | 'ADD_COMMENTS'
  | 'LINK_ISSUES';

function defaultUserRequester(): JiraRequester {
  return (url, init) => api.asUser().requestJira(url, init);
}

export function validateIssueId(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Invalid issueId');
  }
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
    throw new Error('Invalid issueId format');
  }
  return trimmed;
}

export function validateProjectKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new Error('Project keys must be an array');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new Error('Invalid project key');
    }
    const key = item.trim().toUpperCase();
    if (!/^[A-Z0-9_]{1,32}$/.test(key)) {
      throw new Error('Invalid project key format');
    }
    if (!out.includes(key)) {
      out.push(key);
    }
  }
  return out;
}

export function validateNonEmptyText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') {
    throw new Error('Expected string input');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new Error(`Text must be 1..${maxLength} characters`);
  }
  return trimmed;
}

/**
 * Bulk-checks which issue IDs the current user can view, failing closed on error.
 */
export async function filterVisibleIssueIds(
  issueIds: readonly string[],
  requestAsUser: JiraRequester = defaultUserRequester(),
): Promise<Set<string>> {
  const cleanIds = [...new Set(issueIds.map((id) => id.trim()))].filter((id) =>
    /^\d+$/.test(id),
  );
  if (cleanIds.length === 0) {
    return new Set<string>();
  }

  const visible = new Set<string>();
  const chunkSize = 50;

  try {
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
      const chunk = cleanIds.slice(i, i + chunkSize);
      const jql = `id in (${chunk.join(',')})`;
      const res = await requestAsUser(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jql,
          maxResults: chunk.length,
          fields: ['key'],
        }),
      });

      if (!res.ok) {
        return new Set<string>();
      }

      const data = (await res.json()) as { issues?: Array<{ id?: unknown }> };
      if (!Array.isArray(data.issues)) {
        return new Set<string>();
      }
      for (const issue of data.issues) {
        if (typeof issue.id === 'string' && issue.id.length > 0) {
          visible.add(issue.id);
        }
      }
    }
    return visible;
  } catch {
    return new Set<string>();
  }
}

/**
 * Checks whether the current user is a Jira or project admin; fails closed on error.
 */
export async function checkUserIsAdmin(
  projectKey?: string,
  requestAsUser: JiraRequester = defaultUserRequester(),
): Promise<boolean> {
  try {
    const cleanProject =
      projectKey && /^[A-Za-z0-9_]{1,32}$/.test(projectKey.trim())
        ? projectKey.trim().toUpperCase()
        : undefined;

    const url = cleanProject
      ? route`/rest/api/3/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS&projectKey=${cleanProject}`
      : route`/rest/api/3/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS`;

    const res = await requestAsUser(url, {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return false;
    }

    const data = (await res.json()) as {
      permissions?: Record<string, { havePermission?: unknown }>;
    };
    const perms = data.permissions;
    if (!perms) {
      return false;
    }
    return (
      perms.ADMINISTER?.havePermission === true ||
      perms.ADMINISTER_PROJECTS?.havePermission === true
    );
  } catch {
    return false;
  }
}

/**
 * Checks a specific issue-level permission for the current user; fails closed on error.
 */
export async function checkIssuePermission(
  issueId: string,
  permission: JiraPermissionKey,
  requestAsUser: JiraRequester = defaultUserRequester(),
): Promise<boolean> {
  try {
    const cleanId = validateIssueId(issueId);
    const res = await requestAsUser(
      route`/rest/api/3/mypermissions?issueId=${cleanId}&permissions=${permission}`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) {
      return false;
    }
    const data = (await res.json()) as {
      permissions?: Record<string, { havePermission?: unknown }>;
    };
    return data.permissions?.[permission]?.havePermission === true;
  } catch {
    return false;
  }
}
