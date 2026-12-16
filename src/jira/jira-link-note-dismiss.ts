import api, { route } from "@forge/api";
import {
  type CollisionWithIssuesRow,
  type FaultlineRepository,
} from "../db/faultline-repository";
import {
  checkIssuePermission,
  filterVisibleIssueIds,
  type JiraRequester,
  validateNonEmptyText,
} from "./jira-permission-guard";

export interface ActionResult {
  readonly ok: boolean;
  readonly message: string;
  readonly alreadyLinked?: boolean;
  readonly partialFailure?: boolean;
  readonly postedTo?: readonly string[];
  readonly failedOn?: readonly string[];
}

export interface NoteDraft {
  readonly draft: string;
  readonly warning: string;
  readonly otherIssueKey: string;
}

function defaultUserRequester(): JiraRequester {
  return (url, init) => api.asUser().requestJira(url, init);
}

function isCollisionChanged(row: CollisionWithIssuesRow): boolean {
  return row.hash_a !== row.issue_a_hash || row.hash_b !== row.issue_b_hash;
}

async function loadAuthorizedCollision(
  repo: FaultlineRepository,
  collisionId: string,
  requestAsUser: JiraRequester,
): Promise<CollisionWithIssuesRow | null> {
  const row = await repo.getCollisionById(collisionId);
  if (!row) {
    return null;
  }
  const visible = await filterVisibleIssueIds(
    [String(row.issue_a), String(row.issue_b)],
    requestAsUser,
  );
  if (!visible.has(String(row.issue_a)) || !visible.has(String(row.issue_b))) {
    return null;
  }
  return row;
}

export async function linkCollisionIssues(params: {
  repo: FaultlineRepository;
  collisionId: string;
  linkTypeName: string;
  reverseDirection?: boolean;
  requestAsUser?: JiraRequester;
}): Promise<ActionResult> {
  const requestAsUser = params.requestAsUser ?? defaultUserRequester();
  const linkTypeName = validateNonEmptyText(params.linkTypeName, 64);

  const row = await loadAuthorizedCollision(
    params.repo,
    params.collisionId,
    requestAsUser,
  );
  if (!row) {
    return { ok: false, message: "Collision not found or not accessible." };
  }

  if (isCollisionChanged(row)) {
    return {
      ok: false,
      message:
        "One of the tickets changed since this collision was detected. Re-run analysis first.",
    };
  }

  const settings = await params.repo.getSettings();
  if (row.verdict === "conflict" || row.verdict === "benign_overlap") {
    return {
      ok: false,
      message:
        "This verdict does not establish a safe Jira link direction. Resolve or review it manually.",
    };
  }

  if (
    row.verdict === "ordering_dependency" &&
    (row.direction === "none" || linkTypeName !== settings.linkTypes.dependency)
  ) {
    return {
      ok: false,
      message:
        "Ordering dependencies require the configured dependency link and a valid execution direction.",
    };
  }
  if (
    row.verdict === "duplicate_work" &&
    linkTypeName !== settings.linkTypes.duplicate
  ) {
    return {
      ok: false,
      message: "Duplicate work must use the configured duplicate link type.",
    };
  }

  const [canLinkA, canLinkB] = await Promise.all([
    checkIssuePermission(String(row.issue_a), "LINK_ISSUES", requestAsUser),
    checkIssuePermission(String(row.issue_b), "LINK_ISSUES", requestAsUser),
  ]);
  if (!canLinkA || !canLinkB) {
    return {
      ok: false,
      message: "You need Link Issues permission on both tickets to link them.",
    };
  }

  const inwardKey =
    row.direction === "b_before_a" ? row.issue_b_key : row.issue_a_key;
  const outwardKey =
    row.direction === "b_before_a" ? row.issue_a_key : row.issue_b_key;

  // Check existing links first (prevents duplicates on double click or existing link).
  const checkRes = await requestAsUser(
    route`/rest/api/3/issue/${inwardKey}?fields=issuelinks`,
    { headers: { Accept: "application/json" } },
  );
  if (checkRes.ok) {
    const issueJson = (await checkRes.json()) as {
      fields?: {
        issuelinks?: Array<{
          type?: { name?: string };
          inwardIssue?: { key?: string };
          outwardIssue?: { key?: string };
        }>;
      };
    };
    const existingLinks = issueJson.fields?.issuelinks ?? [];
    const alreadyExists = existingLinks.some((link) => {
      const sameType =
        link.type?.name?.toLowerCase() === linkTypeName.toLowerCase();
      const targetKey = link.outwardIssue?.key ?? link.inwardIssue?.key ?? "";
      return sameType && targetKey === outwardKey;
    });
    if (alreadyExists) {
      await params.repo.recordFeedback(row.id, "linked", linkTypeName);
      return {
        ok: true,
        alreadyLinked: true,
        message: `${inwardKey} and ${outwardKey} are already linked (${linkTypeName}).`,
      };
    }
  }

  const createRes = await requestAsUser(route`/rest/api/3/issueLink`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      type: { name: linkTypeName },
      inwardIssue: { key: inwardKey },
      outwardIssue: { key: outwardKey },
    }),
  });

  if (!createRes.ok) {
    return {
      ok: false,
      message: `Jira rejected the link request (HTTP ${createRes.status}).`,
    };
  }

  await params.repo.recordFeedback(row.id, "linked", linkTypeName);
  return {
    ok: true,
    message: `Linked ${inwardKey} and ${outwardKey} (${linkTypeName}).`,
  };
}

export async function dismissCollisionAction(params: {
  repo: FaultlineRepository;
  collisionId: string;
  currentIssueId: string;
  reason: string;
  requestAsUser?: JiraRequester;
}): Promise<ActionResult> {
  const requestAsUser = params.requestAsUser ?? defaultUserRequester();
  const reason = validateNonEmptyText(params.reason, 400);

  const row = await loadAuthorizedCollision(
    params.repo,
    params.collisionId,
    requestAsUser,
  );
  if (!row) {
    return { ok: false, message: "Collision not found or not accessible." };
  }

  const canEdit = await checkIssuePermission(
    params.currentIssueId,
    "EDIT_ISSUES",
    requestAsUser,
  );
  if (!canEdit) {
    return {
      ok: false,
      message: "You need Edit Issues permission on this ticket to dismiss.",
    };
  }

  await params.repo.dismissCollision(params.collisionId, reason);
  return { ok: true, message: "Collision dismissed." };
}

export async function previewCollisionNote(params: {
  repo: FaultlineRepository;
  collisionId: string;
  currentIssueId: string;
  requestAsUser?: JiraRequester;
}): Promise<{ ok: true; data: NoteDraft } | { ok: false; message: string }> {
  const requestAsUser = params.requestAsUser ?? defaultUserRequester();
  const row = await loadAuthorizedCollision(
    params.repo,
    params.collisionId,
    requestAsUser,
  );
  if (!row) {
    return { ok: false, message: "Collision not found or not accessible." };
  }

  const [canCommentA, canCommentB] = await Promise.all([
    checkIssuePermission(String(row.issue_a), "ADD_COMMENTS", requestAsUser),
    checkIssuePermission(String(row.issue_b), "ADD_COMMENTS", requestAsUser),
  ]);
  if (!canCommentA || !canCommentB) {
    return {
      ok: false,
      message: "You need Add Comments permission on both tickets.",
    };
  }

  const isA = String(row.issue_a) === params.currentIssueId;
  const otherKey = isA ? row.issue_b_key : row.issue_a_key;

  // Chapter 18: avoid quotes by default in notes so restricted wording is not copied.
  const draftLines = [
    `Faultline check (${row.verdict.replace("_", " ")}) on ${row.entity_key} with ${row.issue_a_key} and ${row.issue_b_key}.`,
    row.suggested_order
      ? `Suggested coordination: ${row.suggested_order}`
      : "Suggested coordination: review both tickets before starting implementation.",
  ];

  return {
    ok: true,
    data: {
      draft: draftLines.join("\n"),
      warning:
        "This note will be posted to both tickets. Quotes are omitted by default so restricted wording is not copied.",
      otherIssueKey: otherKey,
    },
  };
}

function textToAdfComment(text: string): Record<string, unknown> {
  const paragraphs = text.split(/\r?\n/).map((line) => ({
    type: "paragraph",
    content: line.length > 0 ? [{ type: "text", text: line }] : [],
  }));
  return {
    body: {
      type: "doc",
      version: 1,
      content: paragraphs,
    },
  };
}

export async function postCollisionNote(params: {
  repo: FaultlineRepository;
  collisionId: string;
  noteText: string;
  requestAsUser?: JiraRequester;
}): Promise<ActionResult> {
  const requestAsUser = params.requestAsUser ?? defaultUserRequester();
  const noteText = validateNonEmptyText(params.noteText, 2000);

  const row = await loadAuthorizedCollision(
    params.repo,
    params.collisionId,
    requestAsUser,
  );
  if (!row) {
    return { ok: false, message: "Collision not found or not accessible." };
  }

  if (isCollisionChanged(row)) {
    return {
      ok: false,
      message:
        "One of the tickets changed since this collision was detected. Re-run analysis first.",
    };
  }

  const [canCommentA, canCommentB] = await Promise.all([
    checkIssuePermission(String(row.issue_a), "ADD_COMMENTS", requestAsUser),
    checkIssuePermission(String(row.issue_b), "ADD_COMMENTS", requestAsUser),
  ]);
  if (!canCommentA || !canCommentB) {
    return {
      ok: false,
      message: "You need Add Comments permission on both tickets.",
    };
  }

  const payload = JSON.stringify(textToAdfComment(noteText));
  const targets = [row.issue_a_key, row.issue_b_key];
  const postedTo: string[] = [];
  const failedOn: string[] = [];

  for (const issueKey of targets) {
    const res = await requestAsUser(
      route`/rest/api/3/issue/${issueKey}/comment`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: payload,
      },
    );
    if (res.ok) {
      postedTo.push(issueKey);
    } else {
      failedOn.push(issueKey);
    }
  }

  if (failedOn.length > 0) {
    return {
      ok: false,
      partialFailure: postedTo.length > 0,
      postedTo,
      failedOn,
      message:
        postedTo.length > 0
          ? `Posted note to ${postedTo.join(", ")}, but failed on ${failedOn.join(", ")}.`
          : `Failed to post note on ${failedOn.join(", ")}.`,
    };
  }

  await params.repo.recordFeedback(
    row.id,
    "noted",
    "Note posted to both tickets",
  );
  return {
    ok: true,
    postedTo,
    failedOn: [],
    message: `Posted note to ${postedTo.join(" and ")}.`,
  };
}
