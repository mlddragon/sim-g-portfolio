# Known security issues

This portfolio snapshot documents two source-validated security findings from
the first snapshot. SIM-G-001 is still open and unfixed. SIM-G-002 is fixed in
this refresh. Documentation makes the open limitation visible; it does not
remove its impact. Do not treat this snapshot as cleared
for production use or deployment with real sensitive data.

| ID                                                       | Severity | Issue                                                          | Status        |
| -------------------------------------------------------- | -------- | -------------------------------------------------------------- | ------------- |
| [SIM-G-001](docs/issues/SIM-G-001-drive-append-race.md)  | Medium   | Drive append can overwrite an intervening edit                 | Open, unfixed |
| [SIM-G-002](docs/issues/SIM-G-002-notion-child-title.md) | Low      | An allowed Notion parent can disclose a restricted child title | Fixed         |

Each record describes the affected situation, bounded impact, available
workarounds, remediation direction and checks required before closing it.
The findings were validated through source review; no live-provider exploit or
real-user-data test was performed. Passing tests do not establish that these
uncovered cases are safe or that no other vulnerabilities exist.

Use synthetic fixtures for evaluation. Report newly suspected vulnerabilities
privately under [the security policy](SECURITY.md); do not include credentials,
provider payloads or real knowledge records in public reports.
