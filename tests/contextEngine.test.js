import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIssueReadiness, isValidIssueKey } from '../src/engine/contextEngine.js';

const NOW = Date.parse('2026-12-16T00:00:00.000Z');

function readyBundle(overrides = {}) {
  return {
    issue: {
      key: 'CTX-123',
      summary: 'Ship the feature',
      statusCategory: { key: 'indeterminate' },
      assignee: { accountId: 'owner-1', displayName: 'Owner One' },
      description: 'Acceptance criteria:\n- The new flow is available.',
      created: '2026-12-01T10:00:00.000Z',
      duedate: '2026-12-20',
      fixVersions: [{ name: '2026.12' }],
      issueLinks: [],
      subtasks: [],
      pullRequests: []
    },
    linkedSpecs: [{
      id: '98765',
      title: 'Feature specification',
      status: 'OK',
      pageStatus: 'current',
      version: { number: 4, when: '2026-11-30T10:00:00.000Z' }
    }],
    teamwork: {
      available: true,
      data: {
        user: { ari: 'ari:cloud:identity::user/owner-1' },
        teams: [{ id: 'ari:cloud:identity::team/team-1', displayName: 'Platform' }],
        relatedPages: [],
        activeWorkItems: []
      },
      warnings: []
    },
    ...overrides
  };
}

test('validates Jira issue keys before any source work', () => {
  assert.equal(isValidIssueKey('CTX_2-123'), true);
  for (const key of ['ctx-123', 'A-1', 'CTX-', 'CTX-1-extra', null, 123]) {
    assert.equal(isValidIssueKey(key), false);
  }

  const result = evaluateIssueReadiness({ issueKey: 'not-an-issue' }, { now: NOW });
  assert.equal(result.status, 'INVALID_INPUT');
  assert.equal(result.verdict, 'WARNING');
  assert.equal(result.warnings[0].code, 'INVALID_ISSUE_KEY');
});

test('returns a structured invalid-input result for a null context bundle', () => {
  const result = evaluateIssueReadiness(null, { now: null });

  assert.equal(result.status, 'INVALID_INPUT');
  assert.equal(result.readinessScore, 0);
});

test('blocks on unresolved inward blocking links but ignores Relates links', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      issueLinks: [
        {
          direction: 'inward',
          relation: 'is blocked by',
          issue: { key: 'CTX-99', statusCategory: { key: 'indeterminate' } }
        },
        {
          direction: 'inward',
          type: { name: 'Relates', inward: 'relates to' },
          issue: { key: 'CTX-88', statusCategory: { key: 'indeterminate' } }
        }
      ]
    }
  }), { now: NOW });

  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.blockers.length, 1);
  assert.equal(result.blockers[0].evidenceRef, 'CTX-99');
});

test('does not block when the upstream issue is resolved', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      issueLinks: [{
        direction: 'inward',
        type: { name: 'Blocks', inward: 'is blocked by' },
        issue: { key: 'CTX-98', statusCategory: { key: 'done' } }
      }]
    }
  }), { now: NOW });

  assert.equal(result.blockers.length, 0);
  assert.equal(result.verdict, 'READY');
});

test('does not block a downstream issue linked by an outward Blocks relation', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      issueLinks: [{
        direction: 'outward',
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        blocking: true,
        issue: { key: 'CTX-97', statusCategory: { key: 'indeterminate' } }
      }]
    }
  }), { now: NOW });

  assert.equal(result.blockers.length, 0);
  assert.equal(result.verdict, 'READY');
});

test('blocks on any incomplete subtask', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      subtasks: [{ key: 'CTX-124', statusCategory: { key: 'indeterminate' } }]
    }
  }), { now: NOW });

  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.blockers[0].code, 'INCOMPLETE_SUBTASK');
});

test('warns when a linked specification changed after work or its pull request began', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      created: '2026-12-01T10:00:00.000Z',
      pullRequests: [{ createdAt: '2026-12-03T10:00:00.000Z' }]
    },
    linkedSpecs: [{
      id: '98765',
      status: 'OK',
      version: { number: 5, when: '2026-12-04T10:00:00.000Z' }
    }]
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'SPEC_CHANGED_AFTER_WORK_STARTED'));
  assert.ok(result.evidenceRefs.some((reference) => reference.citation.includes('98765 (version 5)')));
});

test('skips spec drift when Jira tracks that the issue never started', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      workStartedAt: null,
      workStartTracked: true
    },
    linkedSpecs: [{
      ...readyBundle().linkedSpecs[0],
      version: { number: 5, when: '2026-12-10T10:00:00.000Z' }
    }]
  }), { now: NOW });

  assert.equal(result.verdict, 'READY');
  assert.ok(!result.warnings.some((warning) => warning.code === 'SPEC_CHANGED_AFTER_WORK_STARTED'));
});

test('warns when a spec changed after an explicit work-start timestamp', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      workStartedAt: '2026-12-02T10:00:00.000Z'
    },
    linkedSpecs: [{
      ...readyBundle().linkedSpecs[0],
      version: { number: 5, when: '2026-12-03T10:00:00.000Z' }
    }]
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'SPEC_CHANGED_AFTER_WORK_STARTED'));
});

test('surfaces archived and restricted Confluence links and marks evidence partial', () => {
  const result = evaluateIssueReadiness(readyBundle({
    linkedSpecs: [
      { id: '111', title: 'Archived spec', status: 'ARCHIVED', pageStatus: 'archived' },
      { id: '222', title: 'Private spec', status: 'INACCESSIBLE', statusCode: 403 }
    ]
  }), { now: NOW });

  assert.equal(result.evidenceCompleteness, 'PARTIAL');
  assert.equal(result.warnings.filter((warning) => warning.code === 'UNVERIFIED_SPEC').length, 2);
  assert.ok(result.warnings.some((warning) => warning.evidenceRef === 'Confluence page 222'));
});

test('does not claim complete spec verification when version metadata is missing', () => {
  const result = evaluateIssueReadiness(readyBundle({
    linkedSpecs: [{
      id: '98765',
      title: 'Spec without version history',
      status: 'OK',
      version: { number: null, when: null }
    }]
  }), { now: NOW });

  assert.equal(result.evidenceCompleteness, 'PARTIAL');
  assert.ok(result.warnings.some((warning) => warning.code === 'SPEC_VERSION_UNAVAILABLE'));
  assert.ok(!result.passedChecks.some((check) => check.code === 'LINKED_SPECS_VERIFIED'));
});

test('warns when spec drift cannot be compared because work start is missing', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, created: null, pullRequests: [] }
  }), { now: NOW });

  assert.equal(result.evidenceCompleteness, 'PARTIAL');
  assert.ok(result.warnings.some((warning) => warning.code === 'WORK_START_TIMESTAMP_UNAVAILABLE'));
  assert.ok(result.degradedSources.includes('Jira'));
});

test('warns for empty descriptions', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, description: '', acceptanceCriteria: null }
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'EMPTY_DESCRIPTION'));
  assert.ok(result.warnings.some((warning) => warning.code === 'MISSING_ACCEPTANCE_CRITERIA'));
});

test('does not treat an acceptance-criteria heading without checklist items as criteria', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, description: 'Acceptance criteria will be added.' }
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'MISSING_ACCEPTANCE_CRITERIA'));
});

test('reads acceptance criteria from Atlassian Document Format objects', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: {
      ...readyBundle().issue,
      acceptanceCriteria: {
        type: 'doc',
        content: [{
          type: 'bulletList',
          content: [{
            type: 'listItem',
            content: [{
              type: 'paragraph',
              content: [{ type: 'text', text: 'The feature is accessible.' }]
            }]
          }]
        }]
      }
    }
  }), { now: NOW });

  assert.ok(result.passedChecks.some((check) => check.code === 'ACCEPTANCE_CRITERIA_PRESENT'));
  assert.ok(!result.warnings.some((warning) => warning.code === 'MISSING_ACCEPTANCE_CRITERIA'));
});

test('warns for an unassigned owner and absent Teamwork Graph team', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, assignee: null },
    teamwork: { available: true, data: { teams: [], relatedPages: [] }, warnings: [] }
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'UNASSIGNED_OWNER'));
  assert.ok(result.warnings.some((warning) => warning.code === 'MISSING_TEAM_CONTEXT'));
});

test('does not duplicate missing-team warning when Teamwork Graph reports a problem', () => {
  const diagnosedResult = evaluateIssueReadiness(readyBundle({
    teamwork: {
      available: true,
      data: { teams: [], relatedPages: [] },
      warnings: [],
      diagnostics: [{
        source: 'Teamwork Graph',
        code: 'TEAM_FIELD_UNAVAILABLE',
        message: 'Team membership is unavailable.'
      }]
    }
  }), { now: NOW });
  const silentResult = evaluateIssueReadiness(readyBundle({
    teamwork: { available: true, data: { teams: [], relatedPages: [] }, warnings: [] }
  }), { now: NOW });

  assert.ok(!diagnosedResult.warnings.some((warning) => warning.code === 'MISSING_TEAM_CONTEXT'));
  assert.ok(silentResult.warnings.some((warning) => warning.code === 'MISSING_TEAM_CONTEXT'));
});

test('uses injected UTC now for overdue due dates and missing release versions', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, duedate: '2026-12-15', fixVersions: [] }
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'OVERDUE_TARGET_DATE'));
  assert.ok(result.warnings.some((warning) => warning.code === 'MISSING_RELEASE_VERSION'));
});

test('rejects invalid calendar dates instead of normalizing them', () => {
  const result = evaluateIssueReadiness(readyBundle({
    issue: { ...readyBundle().issue, duedate: '2026-02-31' }
  }), { now: NOW });

  assert.ok(result.warnings.some((warning) => warning.code === 'INVALID_TARGET_DATE'));
});

test('marks silent empty Teamwork Graph responses partial and names the degraded source', () => {
  const result = evaluateIssueReadiness(readyBundle({
    teamwork: {
      available: true,
      data: { teams: [], relatedPages: [], activeWorkItems: [] },
      warnings: ['No scoped fields were returned.'],
      diagnostics: [{
        source: 'Teamwork Graph',
        code: 'EMPTY_GRAPH_RESULT',
        message: 'No scoped fields were returned.'
      }]
    }
  }), { now: NOW });

  assert.equal(result.evidenceCompleteness, 'PARTIAL');
  assert.ok(result.degradedSources.includes('Teamwork Graph'));
  assert.ok(result.warnings.some((warning) => warning.code === 'TWG_EMPTY_RESPONSE'));
});

test('marks string-only Teamwork Graph diagnostics as partial evidence', () => {
  const result = evaluateIssueReadiness(readyBundle({
    teamwork: {
      available: true,
      data: { teams: [{ id: 'ari:cloud:identity::team/team-1' }], relatedPages: [] },
      warnings: ['The Teamwork Graph team scope is unavailable.']
    }
  }), { now: NOW });

  assert.equal(result.evidenceCompleteness, 'PARTIAL');
  assert.ok(result.degradedSources.includes('Teamwork Graph'));
});

test('handles malformed Teamwork Graph diagnostic containers without throwing', () => {
  const result = evaluateIssueReadiness(readyBundle({
    teamwork: {
      available: true,
      data: { teams: [{ id: 'ari:cloud:identity::team/team-1' }] },
      diagnostics: { code: 'UNEXPECTED_SHAPE' },
      warnings: null
    }
  }), { now: NOW });

  assert.equal(result.status, 'EVALUATED');
  assert.equal(result.verdict, 'READY');
});

test('returns a fully evidenced READY verdict for a clean issue', () => {
  const result = evaluateIssueReadiness(readyBundle(), { now: NOW });

  assert.equal(result.verdict, 'READY');
  assert.equal(result.readinessScore, 100);
  assert.equal(result.evidenceCompleteness, 'COMPLETE');
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.evidenceRefs.some((reference) => reference.citation === 'CTX-123'));
  assert.ok(result.evidenceRefs.some((reference) => reference.citation === 'ari:cloud:identity::team/team-1'));
});
