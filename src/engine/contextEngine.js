const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

function plainText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainText).join(' ');
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (value.type === 'listItem' || value.type === 'taskItem') {
    return `- ${Object.values(value).map(plainText).join(' ')}`;
  }
  return Object.values(value).map(plainText).join(' ');
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dueTimestamp(value) {
  const dateOnly = typeof value === 'string' && value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    const startOfDay = Date.UTC(Number(year), Number(month) - 1, Number(day));
    const parsedDate = new Date(startOfDay);
    if (
      parsedDate.getUTCFullYear() !== Number(year)
      || parsedDate.getUTCMonth() !== Number(month) - 1
      || parsedDate.getUTCDate() !== Number(day)
    ) return null;
    return startOfDay + 24 * 60 * 60 * 1000 - 1;
  }
  return timestamp(value);
}

function done(statusCategory) {
  const key = typeof statusCategory === 'string'
    ? statusCategory
    : statusCategory?.key;
  return String(key ?? '').toLowerCase() === 'done';
}

function check(code, message) {
  return { code, message };
}

function isBlockingLink(link) {
  const relation = [
    link.relation,
    link.type?.name,
    link.type?.inward,
    link.description
  ].filter(Boolean).join(' ').toLowerCase();
  if (relation.includes('relates')) return false;
  const inward = link.direction === 'inward'
    || Boolean(link.inwardIssue)
    || link.direction === undefined && /blocked by/.test(relation);
  return inward && (link.blocking === true || /block/.test(relation));
}

function linkedIssue(link) {
  return link.issue ?? link.inwardIssue ?? link.outwardIssue ?? link;
}

function evidenceForSpec(spec) {
  return {
    source: 'Confluence',
    id: String(spec.id),
    title: spec.title ?? '',
    version: spec.version?.number ?? null,
    citation: `Confluence page ${spec.id}${spec.version?.number == null ? '' : ` (version ${spec.version.number})`}`
  };
}

function deriveWorkStart(issue) {
  const explicitStart = timestamp(issue.workStartedAt ?? issue.workStarted);
  if (explicitStart !== null) return explicitStart;
  const pullRequestTimes = (Array.isArray(issue.pullRequests) ? issue.pullRequests : [])
    .filter((pullRequest) => pullRequest && typeof pullRequest === 'object')
    .map((pullRequest) => timestamp(pullRequest.createdAt ?? pullRequest.timestamp ?? pullRequest.updatedAt))
    .filter((time) => time !== null);
  if (pullRequestTimes.length > 0) return Math.min(...pullRequestTimes);
  if (issue.workStartTracked === true) return Number.POSITIVE_INFINITY;
  return timestamp(issue.created);
}

function invalidResult(issueKey) {
  return {
    issueKey: typeof issueKey === 'string' ? issueKey : null,
    status: 'INVALID_INPUT',
    verdict: 'WARNING',
    readinessScore: 0,
    evidenceCompleteness: 'PARTIAL',
    degradedSources: [],
    blockers: [],
    warnings: [check('INVALID_ISSUE_KEY', 'Provide a valid Jira issue key matching PROJECT-123 before requesting source data.')],
    passedChecks: [],
    evidenceRefs: [],
    recommendedNextActions: ['Correct the Jira issue key and run the readiness check again.'],
    ownerContext: { assignee: null, teams: [] }
  };
}

export function isValidIssueKey(issueKey) {
  return typeof issueKey === 'string' && ISSUE_KEY_PATTERN.test(issueKey);
}

export function evaluateIssueReadiness(contextBundle = {}, options = {}) {
  const bundle = contextBundle && typeof contextBundle === 'object' ? contextBundle : {};
  const settings = options && typeof options === 'object' ? options : {};
  const issue = bundle.issue && typeof bundle.issue === 'object' ? bundle.issue : {};
  const issueKey = issue.key ?? bundle.issueKey;
  if (!isValidIssueKey(issueKey)) return invalidResult(issueKey);

  const blockers = [];
  const warnings = [];
  const passedChecks = [];
  const evidenceRefs = [{
    source: 'Jira',
    id: issueKey,
    citation: issueKey
  }];
  const recommendedNextActions = [];
  const rawSpecs = Array.isArray(bundle.linkedSpecs) ? bundle.linkedSpecs : [];
  const specs = rawSpecs.filter((spec) => spec && typeof spec === 'object');
  const teamwork = bundle.teamwork && typeof bundle.teamwork === 'object'
    ? bundle.teamwork
    : { available: false, data: {}, warnings: [] };
  const teamworkData = teamwork.data ?? {};
  const graphDiagnostics = Array.isArray(teamwork.diagnostics)
    ? teamwork.diagnostics.filter(Boolean)
    : (Array.isArray(teamwork.warnings) ? teamwork.warnings : []).filter(Boolean).map((warning) => (
      typeof warning === 'object'
        ? warning
        : { source: 'Teamwork Graph', code: 'SOURCE_DEGRADED', message: warning }
    ));
  const teams = Array.isArray(teamworkData.teams)
    ? teamworkData.teams.filter((team) => team && typeof team === 'object')
    : [];
  const degradedSources = new Set();
  const nowValue = settings.now === undefined ? Date.now() : timestamp(settings.now);
  const now = nowValue === null ? Date.now() : nowValue;

  const addBlocker = (code, message, evidenceRef) => {
    blockers.push({ ...check(code, message), ...(evidenceRef ? { evidenceRef } : {}) });
  };
  const addWarning = (code, message, source, evidenceRef) => {
    warnings.push({
      ...check(code, message),
      ...(source ? { source } : {}),
      ...(evidenceRef ? { evidenceRef } : {})
    });
  };
  const pass = (code, message) => passedChecks.push(check(code, message));

  if (rawSpecs.length !== specs.length) {
    addWarning('INVALID_SPEC_RECORD', 'A linked Confluence reference was malformed and could not be verified.', 'Confluence');
    degradedSources.add('Confluence');
  }

  const blockingLinks = (Array.isArray(issue.issueLinks) ? issue.issueLinks : [])
    .filter((link) => link && typeof link === 'object' && isBlockingLink(link));
  const unresolvedBlockers = blockingLinks.filter((link) => !done(linkedIssue(link).statusCategory));
  if (unresolvedBlockers.length > 0) {
    for (const link of unresolvedBlockers) {
      const linked = linkedIssue(link);
      const key = linked.key ?? 'upstream issue';
      addBlocker('UPSTREAM_BLOCKER', `${key} is an unresolved blocker for ${issueKey}.`, key);
    }
    recommendedNextActions.push('Resolve the upstream blocking issues before shipping.');
  } else {
    pass('NO_UNRESOLVED_BLOCKERS', 'No unresolved upstream blocking issues were found.');
  }

  const incompleteSubtasks = (Array.isArray(issue.subtasks) ? issue.subtasks : [])
    .filter((subtask) => !done(subtask?.statusCategory));
  if (incompleteSubtasks.length > 0) {
    for (const subtask of incompleteSubtasks) {
      addBlocker('INCOMPLETE_SUBTASK', `${subtask.key ?? 'A subtask'} is not in the Done status category.`, subtask.key);
    }
    recommendedNextActions.push('Complete all subtasks before shipping.');
  } else {
    pass('SUBTASKS_COMPLETE', 'All subtasks are in the Done status category.');
  }

  if (specs.length === 0) {
    addWarning('NO_LINKED_SPECS', 'No linked Confluence specifications were available to verify.', 'Confluence');
    degradedSources.add('Confluence');
    recommendedNextActions.push('Link the applicable Confluence specification to the Jira issue.');
  }

  const workStart = deriveWorkStart(issue);
  const hasTimestampedSpec = specs.some((spec) => (
    spec.status === 'OK' && timestamp(spec.version?.when) !== null
  ));
  if (hasTimestampedSpec && workStart === null) {
    addWarning(
      'WORK_START_TIMESTAMP_UNAVAILABLE',
      'The Jira issue and linked pull requests did not provide a usable work-start timestamp, so specification drift could not be checked.',
      'Jira',
      issueKey
    );
    degradedSources.add('Jira');
    recommendedNextActions.push('Add or verify the Jira created date or link a pull request with a timestamp.');
  }
  for (const spec of specs) {
    if (!spec.id) {
      addWarning('UNVERIFIED_SPEC', 'A linked Confluence reference did not include a page ID.', 'Confluence');
      degradedSources.add('Confluence');
      recommendedNextActions.push('Check the Jira issue links and provide a Confluence page ID.');
      continue;
    }
    const ref = evidenceForSpec(spec);
    evidenceRefs.push(ref);
    if (spec.status !== 'OK') {
      addWarning(
        'UNVERIFIED_SPEC',
        `Confluence page ${spec.id} could not be verified (${spec.status ?? 'unknown status'}${spec.statusCode ? `, HTTP ${spec.statusCode}` : ''}).`,
        'Confluence',
        ref.citation
      );
      degradedSources.add('Confluence');
      recommendedNextActions.push(`Restore access to or replace Confluence page ${spec.id}.`);
      continue;
    }
    const changedAt = timestamp(spec.version?.when);
    if (spec.version?.number == null || changedAt === null) {
      addWarning(
        'SPEC_VERSION_UNAVAILABLE',
        `Confluence page ${spec.id} did not provide a usable version number and timestamp.`,
        'Confluence',
        ref.citation
      );
      degradedSources.add('Confluence');
      recommendedNextActions.push(`Verify the version history for Confluence page ${spec.id}.`);
    }
    if (workStart !== null && changedAt !== null && changedAt > workStart) {
      addWarning(
        'SPEC_CHANGED_AFTER_WORK_STARTED',
        `Confluence page ${spec.id} version ${spec.version?.number ?? 'unknown'} changed after work started.`,
        'Confluence',
        ref.citation
      );
      recommendedNextActions.push(`Review the changes in Confluence page ${spec.id} against the implementation.`);
    }
  }
  if (
    specs.length > 0
    && workStart !== null
    && specs.every((spec) => (
      spec.status === 'OK'
      && spec.version?.number != null
      && timestamp(spec.version?.when) !== null
    ))
  ) {
    pass('LINKED_SPECS_VERIFIED', 'All linked Confluence specifications were accessible and have verifiable version metadata.');
  }

  const description = plainText(issue.description).trim();
  if (description.length === 0) {
    addWarning('EMPTY_DESCRIPTION', 'The Jira issue has no description.', 'Jira', issueKey);
    recommendedNextActions.push('Add a concise issue description.');
  } else {
    pass('DESCRIPTION_PRESENT', 'The Jira issue has a description.');
  }
  const acceptanceCriteria = plainText(issue.acceptanceCriteria).trim();
  const hasCriteriaInDescription = /^\s*(?:[-*+]\s+|\d+[.)]\s+|\[[ xX]\]\s+)\S/m.test(description);
  if (acceptanceCriteria.length === 0 && !hasCriteriaInDescription) {
    addWarning('MISSING_ACCEPTANCE_CRITERIA', 'No acceptance-criteria checklist or bullet points were found.', 'Jira', issueKey);
    recommendedNextActions.push('Add acceptance criteria as a checklist or bullet list.');
  } else {
    pass('ACCEPTANCE_CRITERIA_PRESENT', 'Acceptance criteria or checklist bullets were found.');
  }

  if (!issue.assignee) {
    addWarning('UNASSIGNED_OWNER', 'The Jira issue has no assignee.', 'Jira', issueKey);
    recommendedNextActions.push('Assign an accountable owner to the Jira issue.');
  } else {
    evidenceRefs.push({
      source: 'Jira',
      id: issue.assignee.accountId ?? issue.assignee.displayName ?? 'assignee',
      citation: `Assignee: ${issue.assignee.displayName ?? issue.assignee.accountId ?? 'unknown'}`
    });
    pass('OWNER_ASSIGNED', 'The Jira issue has an assigned owner.');
  }

  const teamAris = teams.map((team) => team.id ?? team.ari).filter(Boolean);
  for (const ari of teamAris) {
    evidenceRefs.push({ source: 'Teamwork Graph', id: ari, citation: ari });
  }
  const graphReportedProblem = graphDiagnostics.some((d) =>
    typeof d === 'object' && d.source === 'Teamwork Graph' && d.code !== 'EMPTY_GRAPH_RESULT'
  ) || teamwork.available === false;
  if (teamAris.length === 0) {
    if (!graphReportedProblem) {
      addWarning('MISSING_TEAM_CONTEXT', 'No Teamwork Graph team context was found for the issue owner.', 'Teamwork Graph');
      recommendedNextActions.push('Confirm the owner’s team membership and Teamwork Graph permissions.');
    }
  } else {
    pass('TEAM_CONTEXT_FOUND', 'Teamwork Graph returned at least one team for the issue owner.');
  }

  const dateDue = dueTimestamp(issue.duedate);
  if (issue.duedate) {
    if (dateDue === null) {
      addWarning('INVALID_TARGET_DATE', `The target date ${issue.duedate} is not a valid date.`, 'Jira', issueKey);
      recommendedNextActions.push('Correct the Jira target date.');
    } else if (dateDue < now) {
      addWarning('OVERDUE_TARGET_DATE', `The target date ${issue.duedate} has passed.`, 'Jira', issueKey);
      recommendedNextActions.push('Update the overdue target date or confirm a revised delivery plan.');
    } else {
      pass('TARGET_DATE_CURRENT', 'The target date has not passed.');
    }
  }
  if (!Array.isArray(issue.fixVersions) || issue.fixVersions.length === 0) {
    addWarning('MISSING_RELEASE_VERSION', 'No Jira fix version is assigned to the issue.', 'Jira', issueKey);
    recommendedNextActions.push('Assign the release fix version for this issue.');
  } else {
    pass('RELEASE_VERSION_PRESENT', 'At least one Jira fix version is assigned.');
  }

  for (const diagnostic of [
    ...(Array.isArray(bundle.warnings) ? bundle.warnings.filter(Boolean) : []),
    ...graphDiagnostics,
    ...specs.flatMap((spec) => Array.isArray(spec.warnings) ? spec.warnings.filter(Boolean) : [])
  ]) {
    if (diagnostic.code === 'EMPTY_GRAPH_RESULT') continue;
    const source = diagnostic.source ?? 'Unknown';
    const message = diagnostic.message ?? 'The source returned a diagnostic warning.';
    const code = diagnostic.code ?? 'SOURCE_DEGRADED';
    addWarning(code, message, source);
    if (source === 'Confluence' || source === 'Teamwork Graph') degradedSources.add(source);
  }
  if (teamwork.available === false) degradedSources.add('Teamwork Graph');
  if (graphDiagnostics.some((warning) => (
    typeof warning === 'object' && warning.code === 'EMPTY_GRAPH_RESULT'
  ))) {
    addWarning(
      'TWG_EMPTY_RESPONSE',
      'Teamwork Graph returned an empty response; scoped fields may have been silently omitted.',
      'Teamwork Graph'
    );
    degradedSources.add('Teamwork Graph');
  }

  const score = Math.max(0, Math.min(100, 100 - blockers.length * 25 - warnings.length * 8));
  const verdict = blockers.length > 0 ? 'BLOCKED' : warnings.length > 0 ? 'WARNING' : 'READY';
  return {
    issueKey,
    status: 'EVALUATED',
    verdict,
    readinessScore: score,
    evidenceCompleteness: degradedSources.size > 0 ? 'PARTIAL' : 'COMPLETE',
    degradedSources: [...degradedSources].sort(),
    blockers,
    warnings,
    passedChecks,
    evidenceRefs,
    recommendedNextActions: [...new Set(recommendedNextActions)],
    ownerContext: {
      assignee: issue.assignee ?? null,
      teams
    }
  };
}
