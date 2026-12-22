import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import { verifyShipReadiness } from '../src/index.js';
import { handler as resolverHandler } from '../src/resolvers/index.js';
import { fetchJiraIssueContext } from '../src/services/jiraService.js';
import { fetchTeamworkContext } from '../src/services/twgService.js';

function response(body) {
  return {
    ok: true,
    json: async () => body
  };
}

test('panel resolver and Rovo action export the same deterministic invalid-input result', async () => {
  const actionResult = await verifyShipReadiness({ issueKey: 'invalid' }, {});
  const panelResult = await resolverHandler({
    call: {
      functionKey: 'getReadiness',
      payload: { issueKey: 'invalid' },
      context: {}
    }
  }, {});

  assert.deepEqual(panelResult, actionResult);
  assert.equal(panelResult.status, 'INVALID_INPUT');
});

test('Jira connector preserves ADF bullets and links and selects non-empty criteria fields', async (t) => {
  const requests = [];
  const requestJira = async (route) => {
    const path = route.value;
    requests.push(path);
    if (path.includes('/remotelink')) return response([]);
    return response({
      key: 'CTX-10',
      names: {
        customfield_10100: 'Acceptance Criteria',
        customfield_10200: 'Acceptance Criteria'
      },
      fields: {
        summary: 'Test Jira service',
        description: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: 'Context before the checklist.' }]
            },
            {
              type: 'bulletList',
              content: [{
                type: 'listItem',
                content: [{
                  type: 'paragraph',
                  content: [{
                    type: 'text',
                    text: 'Specification link',
                    marks: [{
                      type: 'link',
                      attrs: { href: 'https://example.atlassian.net/wiki/spaces/ENG/pages/1001/spec' }
                    }]
                  }, {
                    type: 'text',
                    text: 'External page',
                    marks: [{
                      type: 'link',
                      attrs: { href: 'https://example.com/pages/999/not-confluence' }
                    }]
                  }]
                }]
              }]
            }
          ]
        },
        customfield_10100: { type: 'doc', content: [] },
        customfield_10200: {
          type: 'doc',
          content: [{
            type: 'bulletList',
            content: [{
              type: 'listItem',
              content: [{
                type: 'paragraph',
                content: [{ type: 'text', text: 'The result is verifiable.' }]
              }]
            }]
          }]
        },
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        assignee: { accountId: 'owner-1', displayName: 'Owner One' },
        issuelinks: [
          {
            type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            inwardIssue: {
              key: 'CTX-11',
              fields: { status: { statusCategory: { key: 'indeterminate' } } }
            }
          },
          {
            type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
            outwardIssue: {
              key: 'CTX-12',
              fields: { status: { statusCategory: { key: 'indeterminate' } } }
            }
          }
        ],
        subtasks: [],
        fixVersions: []
      }
    });
  };
  t.mock.method(api, 'asUser', () => ({ requestJira }));

  const result = await fetchJiraIssueContext('CTX-10');

  assert.match(result.issue.description, /Context before the checklist\.\n- Specification link/);
  assert.match(result.issue.description, /https:\/\/example\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/1001\/spec/);
  assert.match(result.issue.acceptanceCriteria, /The result is verifiable\./);
  assert.deepEqual(result.linkedSpecIds, ['1001']);
  assert.equal(result.issue.issueLinks[0].blocking, true);
  assert.equal(result.issue.issueLinks[1].blocking, false);
  assert.equal(result.issue.issueLinks[1].direction, 'outward');
  assert.equal(requests.length, 2);
  assert.ok(requests[0].includes('&expand=names'));
  assert.ok(!requests.some((path) => path.endsWith('/field')));
});

test('Jira connector derives work start from the first status change in changelog', async (t) => {
  let includeChangelog = true;
  const requests = [];
  const requestJira = async (path) => {
    requests.push(path.value);
    if (path.value.includes('/remotelink')) return response([]);
    return response({
      key: 'CTX-10',
      fields: {},
      ...(includeChangelog && {
        changelog: {
          histories: [
            {
              created: '2026-01-02T00:00:00.000Z',
              items: [{ field: 'status' }]
            },
            {
              created: '2026-01-01T00:00:00.000Z',
              items: [{ field: 'summary' }]
            }
          ]
        }
      })
    });
  };
  t.mock.method(api, 'asUser', () => ({ requestJira }));

  const trackedResult = await fetchJiraIssueContext('CTX-10');
  includeChangelog = false;
  const untrackedResult = await fetchJiraIssueContext('CTX-10');

  assert.equal(trackedResult.issue.workStartedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(trackedResult.issue.workStartTracked, true);
  assert.equal(untrackedResult.issue.workStartedAt, null);
  assert.ok(requests[0].includes('&expand=names,changelog'));
});

test('Teamwork Graph keeps partial data and filters terminal work-item statuses', async (t) => {
  const requestTeamworkGraph = async (query) => {
    if (query.includes('contextgate_health')) {
      return response({ data: { echo: 'ContextGate' } });
    }
    return response({
      data: {
        atlassianUserInTeams: {
          edges: [{ node: { id: 'ari:cloud:identity::team/team-1', displayName: 'Platform' } }]
        },
        atlassianUserWorkItems: {
          edges: [
            { node: { __typename: 'JiraWorkItem', id: 'open', status: { name: 'In Progress' } } },
            { node: { __typename: 'JiraWorkItem', id: 'resolved', status: { name: 'Resolved' } } },
            { node: { __typename: 'JiraWorkItem', id: 'cancelled', status: { name: 'Cancelled' } } }
          ]
        }
      },
      errors: [{ message: 'A related field could not be resolved.' }]
    });
  };
  t.mock.method(api, 'asUser', () => ({ requestTeamworkGraph }));

  const result = await fetchTeamworkContext('owner-1');

  assert.equal(result.available, true);
  assert.equal(result.data.teams.length, 1);
  assert.deepEqual(result.data.activeWorkItems.map((item) => item.id), ['open']);
  assert.ok(result.diagnostics.some((warning) => warning.code === 'USER_CONTEXT_PARTIAL'));
  assert.deepEqual(result.warnings, result.diagnostics.map((warning) => warning.message));
});

test('Teamwork Graph retries temporarily unavailable errors and returns successful data', async (t) => {
  let userContextAttempts = 0;
  const retryDelays = [];
  const requestTeamworkGraph = async (query) => {
    if (query.includes('contextgate_health')) {
      return response({ data: { echo: 'ContextGate' } });
    }
    userContextAttempts += 1;
    if (userContextAttempts < 3) {
      return response({ errors: [{ message: 'Permission checks are temporarily unavailable' }] });
    }
    return response({
      data: {
        atlassianUserInTeams: {
          edges: [{ node: { id: 'team-1', displayName: 'Platform' } }]
        },
        atlassianUserWorkItems: { edges: [] }
      }
    });
  };
  t.mock.method(api, 'asUser', () => ({ requestTeamworkGraph }));
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    retryDelays.push(delay);
    callback();
  });

  const result = await fetchTeamworkContext('owner-1');

  assert.equal(userContextAttempts, 3);
  assert.deepEqual(retryDelays, [700, 700]);
  assert.deepEqual(result.data.teams, [{ id: 'team-1', displayName: 'Platform' }]);
});

test('Teamwork Graph does not add an empty-result warning when GraphQL errors explain missing fields', async (t) => {
  const requestTeamworkGraph = async (query) => response(query.includes('contextgate_health')
    ? { data: { echo: 'ContextGate' } }
    : { data: {}, errors: [{ message: 'The team scope is not available.' }] });
  t.mock.method(api, 'asUser', () => ({ requestTeamworkGraph }));

  const result = await fetchTeamworkContext('owner-1');

  assert.ok(result.diagnostics.some((warning) => warning.code === 'USER_CONTEXT_PARTIAL'));
  assert.ok(result.diagnostics.some((warning) => warning.code === 'TEAM_FIELD_UNAVAILABLE'));
  assert.ok(!result.diagnostics.some((warning) => warning.code === 'EMPTY_GRAPH_RESULT'));
});

test('Teamwork Graph reports genuinely silent empty results', async (t) => {
  const requestTeamworkGraph = async (query) => response(query.includes('contextgate_health')
    ? { data: { echo: 'ContextGate' } }
    : {
        data: {
          atlassianUserInTeams: { edges: [] },
          atlassianUserWorkItems: { edges: [] }
        }
      });
  t.mock.method(api, 'asUser', () => ({ requestTeamworkGraph }));

  const result = await fetchTeamworkContext('owner-1');

  assert.ok(result.diagnostics.some((warning) => warning.code === 'EMPTY_GRAPH_RESULT'));
});
