# Security policy

## Reporting a vulnerability

Do not open a public issue for a suspected credential leak, authentication
bypass or quota-spending vulnerability. Use GitHub's private vulnerability
reporting for this repository, or contact the maintainers privately through the
organisation profile.

Include the affected version, a minimal reproduction and whether any real
provider credential was exposed. Never attach live tokens or raw proxy logs.

## Supported versions

Only the latest released minor version receives security fixes.

## Operational boundary

Sublet is local developer tooling, not a production API service. It consumes
credentials and undocumented subscription endpoints supplied for provider
clients; provider policy or wire behaviour may change without notice.

The default listener is loopback-only. A non-loopback bind requires
`SUBLET_TOKEN`. Completion POSTs are JSON-only, and tokenless loopback rejects
browser-origin/fetch-metadata requests and unexpected Host values.

Optional JSONL logs are redacted and owner-only, but redaction is best effort.
Treat log files and capability/canary artifacts as sensitive operational data.
