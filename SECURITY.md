# Security Policy

## Supported versions

Only the latest release on `master` receives security fixes. There is no LTS branch.

| Version | Supported |
| --- | --- |
| 1.x (latest) | Yes |
| Older | No |

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private reporting instead: go to the
[Security tab](https://github.com/richie-rich90454/download-site/security) and choose
**Report a vulnerability**. That opens a private advisory only the maintainers can see.

Please include:

- what is affected (route, component, configuration),
- the version or commit,
- exact reproduction steps or a proof of concept,
- what an attacker gains,
- any suggested fix.

You can expect an acknowledgement within a few days. Once a fix ships you are credited in
the release notes unless you ask not to be.

## Scope

In scope: the server and its public UI, the download and update endpoints, authentication of
admin and webhook endpoints, the release providers, and the Docker image.

Out of scope: vulnerabilities in upstream projects that this repository only calls
(report those upstream), findings that require the attacker to already control the
`ADMIN_API_KEY` or the deployment environment, and missing hardening headers on endpoints
that serve public data only.

## Deployment notes

This server is meant to face the internet. A production deployment should:

- keep `ADMIN_API_KEY`, `WEBHOOK_SECRET` and provider tokens out of source control,
- terminate TLS in front of it (reverse proxy or platform load balancer),
- run it as a non-root user (the Docker image already does).
