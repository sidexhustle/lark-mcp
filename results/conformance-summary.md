# MCP Conformance Summary

| Protocol | Passed scenarios | Failed scenarios | Unexpected failures |
|---|---:|---:|---:|
| 2026-07-28 | 3 | 37 | 8 |
| 2025-11-25 | 0 | 23 | 8 |

## Unexpected failures

| Protocol | Scenario | Evidence |
|---|---|---|
| 2026-07-28 | json-schema-2020-12 | Failed: This operation was aborted |
| 2026-07-28 | caching | Scenario 'caching' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2026-07-28 | server-stateless | Scenario 'server-stateless' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2026-07-28 | http-header-validation | Failed to set up tests: This operation was aborted |
| 2026-07-28 | tools-call-error | Failed: This operation was aborted |
| 2026-07-28 | dns-rebinding-protection | Scenario 'dns-rebinding-protection' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2026-07-28 | tools-list | Failed: This operation was aborted |
| 2026-07-28 | http-custom-header-server-validation | Failed: This operation was aborted; Check was not observed: custom-header validation setup failed before this case ran.; Check was not observed: custom-header validation setup failed before this case ran.; Check was not observed: custom-header validation setup failed before this case ran.; Check was not observed: custom-header validation setup failed before this case ran. |
| 2025-11-25 | tools-call-error | Scenario 'tools-call-error' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | ping | Scenario 'ping' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | ping | Scenario 'ping' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | server-initialize | Scenario 'server-initialize' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | server-session-lifecycle | Scenario 'server-session-lifecycle' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | json-schema-2020-12 | Scenario 'json-schema-2020-12' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | ping | Scenario 'ping' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |
| 2025-11-25 | tools-list | Scenario 'tools-list' did not complete within 30000ms. The server under test accepted the connection but did not finish the exchange. |

## Classification

Expected failures cover resources, prompts, sampling, elicitation, logging/completions, SSE streaming, and other intentionally unsupported features.

Unexpected failures are non-transport protocol/lifecycle/schema scenarios that fall outside the baseline.
