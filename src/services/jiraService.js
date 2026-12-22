import api, { route } from '@forge/api';

const ISSUE_FIELDS = '*all';

function errorWithStatus(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function requestJson(request, path) {
  const response = await request.requestJira(path);
  if (!response.ok) {
    throw errorWithStatus(`Jira request failed with HTTP ${response.status}.`, response.status);
  }
  return response.json();
}

function textFromAdf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromAdf).join('\n');
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') {
    const links = (Array.isArray(value.marks) ? value.marks : [])
      .filter((mark) => mark.type === 'link' && mark.attrs?.href)
      .map((mark) => mark.attrs.href);
    return [value.text, ...links].join(' ');
  }
  if (value.type === 'listItem' || value.type === 'taskItem') {
    return `- ${textFromAdf(value.content)}`;
  }
  if (value.type === 'inlineCard' || value.type === 'blockCard') {
    return value.attrs?.url ?? '';
  }
  if (Array.isArray(value.content)) return textFromAdf(value.content);
  return Object.entries(value)
    .filter(([key]) => key !== 'type')
    .map(([, child]) => textFromAdf(child))
    .filter(Boolean)
    .join('\n');
}

function confluencePageId(url) {
  if (!url) return null;
  let decoded = url;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    // Keep the original URL when an encoded remote link is malformed.
  }
  if (!/\/wiki(?:\/|$)/i.test(decoded) && !/[?&]pageId=\d+/i.test(decoded)) return null;
  const match = decoded.match(/(?:\/pages\/(?:edit-v2\/)?|pageId=)(\d+)/i);
  return match?.[1] ?? null;
}

function confluencePageIdsInText(text) {
  const urls = text.match(/https?:\/\/[^\s<>"')]+/gi) ?? [];
  return urls
    .map((url) => confluencePageId(url.replace(/[.,;!?]+$/, '')))
    .filter(Boolean);
}

function isPullRequestOrCommit(remoteLink) {
  const value = `${remoteLink.object?.url ?? ''} ${remoteLink.object?.title ?? ''} ${remoteLink.relationship ?? ''}`;
  return /pull.?request|merge request|commit|github|gitlab|bitbucket/i.test(value);
}

async function fetchRemoteLinks(request, issueKey) {
  const remoteLinks = [];
  const seen = new Set();
  const pageSize = 50;
  for (let startAt = 0; startAt < 1000; startAt += pageSize) {
    const path = route`/rest/api/3/issue/${issueKey}/remotelink?startAt=${startAt}&maxResults=${pageSize}`;
    const page = await requestJson(request, path);
    const values = Array.isArray(page) ? page : page?.values ?? page?.results ?? page?.links;
    if (!Array.isArray(values)) {
      throw new Error('Jira returned remote links in an unsupported response shape.');
    }
    const newLinks = values.filter((link) => {
      const identity = link.id ?? `${link.object?.url ?? ''}:${link.relationship ?? ''}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
    remoteLinks.push(...newLinks);
    if (page?.isLast === true || values.length < pageSize || newLinks.length === 0) break;
  }
  return remoteLinks;
}

function firstStatusChangeAt(changelog) {
  const histories = Array.isArray(changelog?.histories) ? changelog.histories : [];
  const times = histories
    .filter((history) => Array.isArray(history?.items)
      && history.items.some((item) => item?.field === 'status'))
    .map((history) => Date.parse(history.created))
    .filter((time) => Number.isFinite(time));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

export async function fetchJiraIssueContext(issueKey) {
  const request = api.asUser();
  const path = route`/rest/api/3/issue/${issueKey}?fields=${ISSUE_FIELDS}&expand=names,changelog`;
  const response = await requestJson(request, path);
  const fields = response.fields ?? {};
  const remoteLinks = await fetchRemoteLinks(request, issueKey);
  const acceptanceCriteria = Object.entries(response.names ?? {})
    .filter(([, name]) => /acceptance criteria/i.test(name ?? ''))
    .map(([fieldId]) => textFromAdf(fields[fieldId]))
    .find((value) => value.trim().length > 0) ?? '';
  const description = textFromAdf(fields.description);
  const issueLinks = (fields.issuelinks ?? []).flatMap((link) => {
    if (link.inwardIssue) {
      const relation = link.type?.inward ?? '';
      return [{
        type: link.type,
        relation,
        description: relation,
        blocking: /block/i.test(relation) && !/relates/i.test(relation),
        direction: 'inward',
        issue: {
          key: link.inwardIssue.key,
          summary: link.inwardIssue.fields?.summary ?? '',
          statusCategory: link.inwardIssue.fields?.status?.statusCategory ?? null
        }
      }];
    }
    if (link.outwardIssue) {
      const relation = link.type?.outward ?? '';
      return [{
        type: link.type,
        relation,
        description: relation,
        blocking: false,
        direction: 'outward',
        issue: {
          key: link.outwardIssue.key,
          summary: link.outwardIssue.fields?.summary ?? '',
          statusCategory: link.outwardIssue.fields?.status?.statusCategory ?? null
        }
      }];
    }
    return [];
  });
  const linkedSpecs = new Set();
  const pullRequests = [];
  for (const pageId of confluencePageIdsInText(`${description} ${acceptanceCriteria}`)) {
    linkedSpecs.add(pageId);
  }
  for (const remoteLink of remoteLinks) {
    const pageId = confluencePageId(remoteLink.object?.url);
    if (pageId) linkedSpecs.add(pageId);
    if (isPullRequestOrCommit(remoteLink)) {
      pullRequests.push({
        url: remoteLink.object?.url ?? '',
        title: remoteLink.object?.title ?? '',
        createdAt: remoteLink.created ?? remoteLink.updated ?? null,
        updatedAt: remoteLink.updated ?? null
      });
    }
  }

  return {
    issue: {
      key: response.key ?? issueKey,
      summary: fields.summary ?? '',
      status: fields.status?.name ?? '',
      statusCategory: fields.status?.statusCategory ?? null,
      priority: fields.priority?.name ?? null,
      assignee: fields.assignee
        ? {
            accountId: fields.assignee.accountId ?? null,
            displayName: fields.assignee.displayName ?? ''
          }
        : null,
      labels: fields.labels ?? [],
      created: fields.created ?? null,
      workStartedAt: firstStatusChangeAt(response.changelog),
      workStartTracked: true,
      updated: fields.updated ?? null,
      duedate: fields.duedate ?? null,
      fixVersions: (fields.fixVersions ?? []).map((version) => ({
        id: version.id,
        name: version.name
      })),
      description,
      acceptanceCriteria,
      issueLinks,
      subtasks: (fields.subtasks ?? []).map((subtask) => ({
        key: subtask.key,
        summary: subtask.fields?.summary ?? '',
        status: subtask.fields?.status?.name ?? '',
        statusCategory: subtask.fields?.status?.statusCategory ?? null
      })),
      pullRequests
    },
    linkedSpecIds: [...linkedSpecs],
    warnings: []
  };
}
