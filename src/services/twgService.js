import api from '@forge/api';

const TEAMWORK_GRAPH_HEALTH_QUERY = `
  query contextgate_health {
    echo(myString: "ContextGate")
  }
`;

const TEAMWORK_GRAPH_USER_QUERY = `
  query contextgate_userContext($userId: ID!) {
    atlassianUserInTeams(userId: $userId, first: 25) {
      edges {
        node {
          ... on AtlassianTeam {
            id
            displayName
            description
          }
        }
      }
    }
    atlassianUserWorkItems(userId: $userId, since: "P30D", first: 25) {
      edges {
        node {
          __typename
          ... on JiraWorkItem {
            id
            status {
              name
            }
          }
        }
      }
    }
  }
`;

const TEAMWORK_GRAPH_RELATED_PAGE_QUERY = `
  query contextgate_relatedPages($pageId: ID!) {
    confluencePageLinkedConfluencePages(id: $pageId, first: 25) {
      edges {
        node {
          ... on ConfluencePage {
            id
            title
          }
        }
      }
    }
  }
`;

const TERMINAL_WORK_ITEM_STATUSES = new Set([
  'done',
  'closed',
  'resolved',
  'released',
  'cancelled',
  'canceled'
]);

function makeWarning(code, message) {
  return { source: 'Teamwork Graph', code, message };
}

function diagnosticEnvelope(available, data, diagnostics) {
  return {
    available,
    data,
    warnings: diagnostics.map((warning) => warning.message),
    diagnostics
  };
}

async function requestGraph(query, variables) {
  const operationName = query.match(/query\s+(\w+)/)?.[1];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await api.asUser().requestTeamworkGraph(query, variables, operationName);
    if (!response.ok) {
      throw new Error(`Teamwork Graph request failed with HTTP ${response.status}.`);
    }
    const body = await response.json();
    const result = {
      data: body.data ?? {},
      errors: Array.isArray(body.errors) ? body.errors : []
    };
    const retryableError = result.errors.some(({ message }) =>
      message?.includes('temporarily unavailable') || message?.includes('cypherQueryV2')
    );
    if (!retryableError || attempt === 2) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

function edgesFor(connection) {
  return Array.isArray(connection?.edges) ? connection.edges : [];
}

function isActiveWorkItem(item) {
  return !TERMINAL_WORK_ITEM_STATUSES.has(String(item?.status?.name ?? '').trim().toLowerCase());
}

function graphErrorMessage(errors) {
  return errors.map((error) => error.message).filter(Boolean).join('; ')
    || 'Teamwork Graph returned query errors.';
}

export async function fetchTeamworkContext(accountId, linkedSpecs = []) {
  const warnings = [];
  const data = {
    user: accountId ? { ari: `ari:cloud:identity::user/${accountId}` } : null,
    teams: [],
    relatedPages: [],
    activeWorkItems: []
  };

  try {
    const { data: health, errors } = await requestGraph(TEAMWORK_GRAPH_HEALTH_QUERY);
    if (errors.length > 0) {
      warnings.push(makeWarning('HEALTH_CHECK_FAILED', graphErrorMessage(errors)));
      return diagnosticEnvelope(false, data, warnings);
    }
    if (health.echo !== 'ContextGate') {
      warnings.push(makeWarning('HEALTH_CHECK_UNVERIFIED', 'Teamwork Graph did not return the expected echo health-check value.'));
      return diagnosticEnvelope(false, data, warnings);
    }
  } catch (error) {
    warnings.push(makeWarning('HEALTH_CHECK_FAILED', `Teamwork Graph health check failed: ${error.message}`));
    return diagnosticEnvelope(false, data, warnings);
  }

  if (!accountId) {
    warnings.push(makeWarning('USER_CONTEXT_MISSING', 'No Atlassian account ID was available for Teamwork Graph lookup.'));
    return diagnosticEnvelope(false, data, warnings);
  }

  try {
    const { data: userContext, errors } = await requestGraph(TEAMWORK_GRAPH_USER_QUERY, {
      userId: data.user.ari
    });
    if (errors.length > 0) {
      warnings.push(makeWarning(
        'USER_CONTEXT_PARTIAL',
        `Teamwork Graph returned partial user context: ${graphErrorMessage(errors)}`
      ));
    }
    if (!Object.prototype.hasOwnProperty.call(userContext, 'atlassianUserInTeams')) {
      warnings.push(makeWarning(
        'TEAM_FIELD_UNAVAILABLE',
        'Teamwork Graph omitted the team-membership field; its scope or permissions may be unavailable.'
      ));
    }
    if (!Object.prototype.hasOwnProperty.call(userContext, 'atlassianUserWorkItems')) {
      warnings.push(makeWarning(
        'WORK_ITEM_FIELD_UNAVAILABLE',
        'Teamwork Graph omitted the work-item field; its scope or permissions may be unavailable.'
      ));
    }
    data.teams = edgesFor(userContext.atlassianUserInTeams)
      .map((edge) => edge.node)
      .filter(Boolean);
    data.activeWorkItems = edgesFor(userContext.atlassianUserWorkItems)
      .map((edge) => edge.node)
      .filter((item) => item?.__typename === 'JiraWorkItem' && isActiveWorkItem(item));
  } catch (error) {
    warnings.push(makeWarning('USER_CONTEXT_UNAVAILABLE', `Teamwork Graph user and team context could not be loaded: ${error.message}`));
  }

  const relatedPageResults = await Promise.all(linkedSpecs.slice(0, 5).map(async (spec) => {
    if (!spec.id || spec.status !== 'OK') return { pages: [], warnings: [] };
    const specWarnings = [];
    try {
      const relatedPageAri = `ari:cloud:confluence::page/${spec.id}`;
      const { data: relatedPagesResult, errors } = await requestGraph(TEAMWORK_GRAPH_RELATED_PAGE_QUERY, {
        pageId: relatedPageAri
      });
      if (errors.length > 0) {
        specWarnings.push(makeWarning(
          'RELATED_PAGES_PARTIAL',
          `Teamwork Graph returned partial related-page context for Confluence page ${spec.id}: ${graphErrorMessage(errors)}`
        ));
      }
      if (!Object.prototype.hasOwnProperty.call(relatedPagesResult, 'confluencePageLinkedConfluencePages')) {
        specWarnings.push(makeWarning(
          'RELATED_PAGES_FIELD_UNAVAILABLE',
          `Teamwork Graph omitted the related-page field for Confluence page ${spec.id}; its scope or permissions may be unavailable.`
        ));
        return { pages: [], warnings: specWarnings };
      }
      const pages = edgesFor(relatedPagesResult.confluencePageLinkedConfluencePages)
        .map((edge) => edge.node)
        .filter(Boolean);
      return { pages, warnings: specWarnings };
    } catch (error) {
      specWarnings.push(makeWarning(
        'RELATED_PAGES_UNAVAILABLE',
        `Related pages for Confluence page ${spec.id} could not be loaded: ${error.message}`
      ));
      return { pages: [], warnings: specWarnings };
    }
  }));
  for (const result of relatedPageResults) {
    data.relatedPages.push(...result.pages);
    warnings.push(...result.warnings);
  }

  data.relatedPages = [...new Map(data.relatedPages.map((page) => [page.id, page])).values()];
  const hasGraphData = data.teams.length > 0
    || data.relatedPages.length > 0
    || data.activeWorkItems.length > 0;
  if (!hasGraphData && warnings.length === 0) {
    warnings.push(makeWarning(
      'EMPTY_GRAPH_RESULT',
      'Teamwork Graph returned no scoped team, page, or work-item data; a missing scope can silently omit results.'
    ));
  }

  return diagnosticEnvelope(true, data, warnings);
}
