import React, { useEffect, useState } from 'react';
import { invoke, view } from '@forge/bridge';
import ForgeReconciler, {
  Button,
  Heading,
  Inline,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text
} from '@forge/react';

function verdictAppearance(verdict) {
  if (verdict === 'READY') return 'success';
  if (verdict === 'BLOCKED') return 'removed';
  return 'warning';
}

function FindingList({ title, findings }) {
  if (!findings?.length) return null;
  return (
    <Stack space="space.100">
      <Heading size="small">{title}</Heading>
      {findings.map((finding, index) => (
        <Text key={`${finding.code}-${index}`}>
          {finding.message}{finding.evidenceRef ? ` (${finding.evidenceRef})` : ''}
        </Text>
      ))}
    </Stack>
  );
}

function ReadinessPanel() {
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  async function verify() {
    setLoading(true);
    setError(null);
    try {
      const context = await view.getContext();
      const issueKey = context.extension?.issue?.key;
      const readiness = await invoke('getReadiness', { issueKey });
      setResult(readiness);
    } catch (requestError) {
      setError(requestError.message ?? 'The readiness check could not be completed.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    verify();
  }, []);

  if (loading && !result) {
    return <Inline space="space.100"><Spinner /><Text>Verifying release context…</Text></Inline>;
  }
  if (error) {
    return (
      <Stack space="space.200">
        <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>
        <Button onClick={verify}>Re-verify Context</Button>
      </Stack>
    );
  }
  if (!result) return null;
  const visibleWarnings = result.status === 'INVALID_INPUT'
    ? result.warnings.slice(1)
    : result.warnings;
  const graphEvidenceCount = result.evidenceRefs.filter((reference) => reference.source === 'Teamwork Graph').length;

  return (
    <Stack space="space.300">
      <Inline space="space.200" alignBlock="center">
        <Heading size="medium">ContextGate Ship Readiness</Heading>
        <Lozenge appearance={verdictAppearance(result.verdict)}>{result.verdict}</Lozenge>
      </Inline>
      <Inline space="space.200">
        <Text>{`${result.readinessScore}/100 readiness score`}</Text>
        <Lozenge appearance={result.evidenceCompleteness === 'COMPLETE' ? 'success' : 'warning'}>
          {`Evidence ${result.evidenceCompleteness}`}
        </Lozenge>
      </Inline>
      {result.status === 'INVALID_INPUT' && (
        <SectionMessage appearance="error">
          <Text>{result.warnings[0]?.message}</Text>
        </SectionMessage>
      )}
      <FindingList title="Blockers" findings={result.blockers} />
      <FindingList title="Warnings" findings={visibleWarnings} />
      <Stack space="space.100">
        <Heading size="small">Owner and team context</Heading>
        <Text>{`Owner: ${result.ownerContext?.assignee?.displayName ?? 'Unassigned'}`}</Text>
        {result.ownerContext?.teams?.length
          ? (
            <>
              {result.ownerContext.teams.slice(0, 3).map((team) => (
                <Text key={team.id ?? team.ari}>{`${team.displayName ?? 'Team'}`}</Text>
              ))}
              {result.ownerContext.teams.length > 3 && (
                <Text>{`+ ${result.ownerContext.teams.length - 3} more teams verified`}</Text>
              )}
            </>
          )
          : <Text>No Teamwork Graph team context was verified.</Text>}
      </Stack>
      {result.evidenceRefs.length > 0 && (
        <Stack space="space.100">
          <Heading size="small">Evidence</Heading>
          {result.evidenceRefs.filter((reference) => reference.source !== 'Teamwork Graph').map((reference, index) => (
            <Text key={`${reference.source}-${reference.id}-${index}`}>{reference.citation}</Text>
          ))}
          {graphEvidenceCount > 0 && (
            <Text>{`Teamwork Graph: ${graphEvidenceCount} team references verified`}</Text>
          )}
        </Stack>
      )}
      {result.recommendedNextActions.length > 0 && (
        <Stack space="space.100">
          <Heading size="small">Recommended next actions</Heading>
          {result.recommendedNextActions.map((action) => <Text key={action}>{action}</Text>)}
        </Stack>
      )}
      <LoadingButton appearance="primary" onClick={verify} isLoading={loading}>Re-verify Context</LoadingButton>
    </Stack>
  );
}

ForgeReconciler.render(<ReadinessPanel />);
