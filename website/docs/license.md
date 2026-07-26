---
id: license
title: License and disclaimer
sidebar_position: 9
---

# License and disclaimer

`sublet` is licensed under the [Apache License, Version 2.0](https://github.com/proofofwork-agency/sublet/blob/main/LICENSE).
Copyright 2026 [ProofOfWork Agency](https://github.com/proofofwork-agency).

This page reproduces the conditions that accompany use. It is **not legal
advice**, and it creates no warranty or obligation on the part of ProofOfWork
Agency. Sections 7 (Disclaimer of Warranty) and 8 (Limitation of Liability) of
the License apply in full.

## No affiliation or endorsement

This project is **not** affiliated with, endorsed by, sponsored by, or officially
connected to Anthropic PBC, OpenAI OpCo LLC, Z.ai / Zhipu AI, xAI Corp.,
OpenRouter Inc., or any of their subsidiaries or affiliates.

"Claude" and "Claude Code" are trademarks of Anthropic PBC. "ChatGPT" and
"Codex" are trademarks of OpenAI OpCo LLC. "GLM" and "Z.ai" are trademarks of
Zhipu AI / Z.ai. "Grok" is a trademark of xAI Corp. "OpenRouter" is a trademark
of OpenRouter Inc. All names and marks are the property of their respective
owners and appear here solely to identify the third-party services this software
can interoperate with.

## You are responsible for your own terms of service

`sublet` reads credentials that **you** already obtained, from files **your own**
vendor CLIs wrote on **your own** machine, and sends requests to those vendors'
endpoints on your behalf.

Whether that is permitted is a question between **you and each provider**.

Coding-plan subscriptions are generally sold for use through the provider's own
client applications. Using those credentials from a different program may fall
outside the plan's intended use and may breach the applicable terms of service,
developer terms, or acceptable-use policy. Consequences can include:

- rate limiting, suspension, or permanent termination of your account
- forfeiture of prepaid subscription value
- loss of access to other services tied to the same account
- claims brought against you by the provider

**You alone are responsible** for reviewing and complying with the terms of every
service you point this software at, and for any consequence of doing so. If you
are unsure whether your intended use is permitted, do not use this software until
you have your own legal advice or written confirmation from the provider.

## No warranty of correctness or availability

The endpoints this software talks to are undocumented in places, change without
notice, and have been observed to differ from the vendors' own published
metadata — see [Findings](./findings.md) for measured examples.

No representation is made that `sublet` will keep working as a provider changes
its API, authentication or terms; that it will report token usage, cost or model
capability correctly; that its output will be complete, accurate or schema-valid;
or that it will be available, secure or free of defects.

Cost figures are **estimates for comparison only** — not a statement of amounts
billed by any provider. Reconcile against your provider's own billing.

## Operator responsibilities

`sublet` holds live credentials in memory and writes refreshed tokens to
`~/.config/sublet/`. It binds `127.0.0.1` by default and refuses to start on a
non-loopback address without a client token.

If you expose it beyond your own machine you assume responsibility for
authentication, TLS, network exposure, protection of the credential files, and
any use of your subscriptions by anyone who can reach the endpoint. An
unauthenticated public instance lets strangers spend your paid plans and may
itself breach a provider's terms.

## No high-risk use

Not designed, tested or certified for applications where failure could lead to
death, injury, or severe environmental or property damage — medical,
safety-critical, aviation, automotive, nuclear or life-support systems included.

## Contributions

Contributions are accepted under Section 5 of the Apache License 2.0: anything
you intentionally submit for inclusion is licensed under the same terms, without
additional conditions.

## If you disagree

If you do not accept these conditions, do not install, run, copy, modify or
distribute this software.
