import api, { route } from '@forge/api';

function makeWarning(code, message, statusCode) {
  return { source: 'Confluence', code, message, ...(statusCode ? { statusCode } : {}) };
}

async function readJson(response) {
  if (!response.ok) {
    const error = new Error(`Confluence request failed with HTTP ${response.status}.`);
    error.statusCode = response.status;
    throw error;
  }
  return response.json();
}

async function fetchSpaceKey(spaceId, request) {
  if (!spaceId) return { spaceKey: null, warning: null };
  try {
    const response = await request.requestConfluence(route`/wiki/api/v2/spaces/${spaceId}`);
    const space = await readJson(response);
    return { spaceKey: space.key ?? null, warning: null };
  } catch (error) {
    return {
      spaceKey: null,
      warning: makeWarning('SPACE_UNAVAILABLE', `Confluence space metadata could not be loaded: ${error.message}`, error.statusCode)
    };
  }
}

export async function fetchConfluencePage(pageId) {
  const request = api.asUser();
  try {
    const path = route`/wiki/api/v2/pages/${pageId}?body-format=storage`;
    const response = await request.requestConfluence(path);
    const page = await readJson(response);
    const pageStatus = String(page.status ?? 'current').toLowerCase();
    const isArchived = pageStatus === 'archived' || pageStatus === 'trashed';
    const space = await fetchSpaceKey(page.spaceId, request);

    return {
      id: String(page.id ?? pageId),
      title: page.title ?? '',
      spaceKey: page.space?.key ?? space.spaceKey,
      version: {
        number: page.version?.number ?? null,
        when: page.version?.when ?? page.version?.createdAt ?? null
      },
      pageStatus,
      status: isArchived ? 'ARCHIVED' : 'OK',
      body: page.body?.storage?.value ?? null,
      warnings: space.warning ? [space.warning] : []
    };
  } catch (error) {
    const statusCode = error.statusCode;
    return {
      id: String(pageId),
      title: '',
      spaceKey: null,
      version: { number: null, when: null },
      pageStatus: statusCode === 404 ? 'not-found' : 'inaccessible',
      status: 'INACCESSIBLE',
      statusCode: statusCode ?? null,
      body: null,
      warnings: [
        makeWarning(
          statusCode === 403 ? 'FORBIDDEN' : (statusCode === 404 ? 'NOT_FOUND' : 'PAGE_UNAVAILABLE'),
          `Confluence page ${pageId} could not be verified: ${error.message}`,
          statusCode
        )
      ]
    };
  }
}

export async function fetchLinkedSpecs(pageIds = []) {
  return Promise.all([...new Set(pageIds.map(String))].map(fetchConfluencePage));
}
