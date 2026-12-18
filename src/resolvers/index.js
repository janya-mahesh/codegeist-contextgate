import { makeResolver } from '@forge/resolver';
import { evaluateIssueReadiness, isValidIssueKey } from '../engine/contextEngine.js';
import { fetchConfluencePage } from '../services/confluenceService.js';
import { fetchJiraIssueContext } from '../services/jiraService.js';
import { fetchTeamworkContext } from '../services/twgService.js';

function issueKeyFrom(payload = {}, context = {}) {
  return payload.issueKey
    ?? context.extension?.issue?.key
    ?? context.jira?.issue?.key
    ?? context.issue?.key
    ?? null;
}

export async function runReadinessAction(payload = {}, context = {}) {
  const issueKey = issueKeyFrom(payload, context);
  if (!isValidIssueKey(issueKey)) {
    return { result: evaluateIssueReadiness({ issueKey }) };
  }

  const jiraContext = await fetchJiraIssueContext(issueKey);
  const linkedSpecs = await Promise.all(jiraContext.linkedSpecIds.map(fetchConfluencePage));
  const teamwork = await fetchTeamworkContext(
    jiraContext.issue.assignee?.accountId ?? null,
    linkedSpecs
  );
  const result = evaluateIssueReadiness({
    issue: jiraContext.issue,
    linkedSpecs,
    teamwork,
    warnings: jiraContext.warnings
  });
  return { result };
}

export async function verifyShipReadiness(payload, context) {
  const { result } = await runReadinessAction(payload, context);
  return result;
}

export async function findStaleSpecs(payload, context) {
  const { result } = await runReadinessAction(payload, context);
  return {
    ...result,
    focus: {
      warnings: result.warnings.filter((warning) => (
        warning.code === 'SPEC_CHANGED_AFTER_WORK_STARTED'
        || warning.code === 'UNVERIFIED_SPEC'
        || warning.code === 'NO_LINKED_SPECS'
      )),
      evidenceRefs: result.evidenceRefs.filter((reference) => reference.source === 'Confluence')
    }
  };
}

export async function checkOwnerContext(payload, context) {
  const { result } = await runReadinessAction(payload, context);
  return {
    ...result,
    focus: {
      ownerContext: result.ownerContext,
      warnings: result.warnings.filter((warning) => (
        warning.source === 'Teamwork Graph'
        || warning.code === 'UNASSIGNED_OWNER'
        || warning.code === 'MISSING_TEAM_CONTEXT'
        || warning.code === 'TWG_EMPTY_RESPONSE'
        || warning.code === 'SOURCE_DEGRADED'
      )),
      evidenceRefs: result.evidenceRefs.filter((reference) => reference.source === 'Teamwork Graph')
    }
  };
}

export const handler = makeResolver({
  getReadiness: async ({ payload, context }) => {
    const { result } = await runReadinessAction(payload, context);
    return result;
  }
});
