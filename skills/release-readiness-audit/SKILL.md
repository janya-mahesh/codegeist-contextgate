---
name: release-readiness-audit
description: Run a deterministic release-readiness audit across a Jira issue, its linked Confluence specifications, and available Teamwork Graph context before shipping or merging work.
allowed-tools: verify-ship-readiness find-stale-specs check-owner-context
---

# Release readiness audit

1. Identify the exact Jira issue key from the user's request. If it is ambiguous, ask which issue to audit instead of guessing.
2. Call `verify-ship-readiness` with the issue key. Report its verdict, score, evidence completeness, blockers, warnings, citations, and recommended next actions without changing the returned verdict.
3. If the user asks about specification freshness, or the readiness result includes specification warnings, call `find-stale-specs` for the same issue. Explain the linked page title, page ID, and version when supplied.
4. If the user asks about ownership or team context, call `check-owner-context` for the same issue. Report whether an assignee and Teamwork Graph team context were found.
5. Treat `PARTIAL` evidence as incomplete verification. Name each degraded source and explain which checks could not be verified.
6. Preserve exact Jira keys, Confluence page IDs and versions, and Teamwork Graph ARIs as citations. Never fill gaps with assumptions.
7. For invalid input, inaccessible or archived pages, unresolved blockers, or missing evidence, clearly report the limitation and the suggested next action.
