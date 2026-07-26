# Disclaimer and conditions of use

**Read this before using `sublet`.** It is not legal advice, and it does not
create any warranty or obligation on the part of ProofOfWork Agency. Use of this
software is governed by the [Apache License 2.0](LICENSE), whose Sections 7
(Disclaimer of Warranty) and 8 (Limitation of Liability) apply in full.

## 1. No affiliation or endorsement

This project is **not** affiliated with, endorsed by, sponsored by, or officially
connected to Anthropic PBC, OpenAI OpCo LLC, Z.ai / Zhipu AI, xAI Corp.,
OpenRouter Inc., or any of their subsidiaries or affiliates.

Third-party names and marks appear only to identify the services this software
can interoperate with. See [NOTICE](NOTICE) for the full trademark statement.

## 2. You are responsible for your own terms of service

`sublet` reads credentials that **you** have already obtained, from files that
**your own** vendor CLIs wrote on **your own** machine, and sends requests to
those vendors' endpoints on your behalf.

Whether doing so is permitted is a question between **you and each provider**.

The subscription plans this software can use are, in general, sold for use
through the provider's own client applications. Using those credentials from a
different program may fall outside the plan's intended use and may breach the
applicable terms of service, developer terms, or acceptable-use policy.
Consequences can include, without limitation:

- rate limiting, suspension, or permanent termination of your account
- forfeiture of prepaid subscription value
- loss of access to other services tied to the same account
- claims brought against you by the provider

**You alone are responsible** for reviewing and complying with the terms of every
service you direct this software to use, and for any consequence of doing so.
ProofOfWork Agency accepts no responsibility for any such consequence.

If you are unsure whether your intended use is permitted, do not use this
software until you have obtained your own legal advice or written confirmation
from the provider.

## 3. No warranty of correctness, availability, or fitness

The behaviour of the third-party endpoints this software talks to is
undocumented in places, changes without notice, and has been observed to differ
from the vendors' own published metadata. See
[the findings document](docs/phase-0-findings.md) for specific examples.

Accordingly, and without limiting Section 7 of the License, no representation is
made that this software will:

- continue to function as any provider changes its API, authentication, or terms
- correctly report token usage, cost, model capability, or any other figure
- produce output that is complete, accurate, schema-valid, or fit for any purpose
- be available, secure, uninterrupted, or free of defects

Cost figures reported by this software are **estimates for comparison only**.
They are not, and must not be relied upon as, a statement of amounts billed by
any provider. Reconcile against your provider's own billing.

## 4. Security responsibilities of the operator

This software holds live credentials in memory and, when tokens are refreshed,
writes them to disk under `~/.config/sublet/`.

It binds to `127.0.0.1` by default and **refuses to start** on a non-loopback
address unless a client token is configured. If you choose to expose it beyond
your own machine, you assume responsibility for:

- authentication, transport security (TLS), and network exposure
- who can reach the endpoint and what they can spend
- protection of the credential and cooldown files it writes
- any use of your subscriptions by anyone who reaches the endpoint

Exposing an unauthenticated instance to an untrusted network would let others
consume your paid plans and may itself breach a provider's terms.

## 5. No high-risk use

This software is not designed, tested, or certified for use in any application
where failure could lead to death, personal injury, or severe environmental or
property damage — including medical, safety-critical, aviation, automotive,
nuclear, or life-support systems. Do not use it in such applications.

## 6. Contributions

Contributions are accepted under Section 5 of the Apache License 2.0: any
contribution you intentionally submit for inclusion is licensed under the same
terms, without additional conditions.

## 7. If you disagree

If you do not accept these conditions, do not install, run, copy, modify, or
distribute this software.
