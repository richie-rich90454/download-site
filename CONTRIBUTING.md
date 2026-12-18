# Contributing

Thank you for contributing to the download server.

## Getting started

1. Fork the repository and clone your fork.
2. Install Node.js 24 (the version in `.nvmrc`) and pnpm 12 or later.
3. Copy `.env.example` to `.env` and fill in at least `GITHUB_TOKEN` and `APPS`.
4. Run `pnpm install`.

## Development workflow

- `pnpm run dev:public` starts the Vite dev server for frontend work.
- `pnpm test` runs the full test suite.
- `pnpm run test -- --coverage` runs tests with coverage (must be 100%).
- `pnpm run typecheck` runs TypeScript type checking.
- `pnpm run lint` runs oxlint and the project's restricted-syntax check.
- `pnpm run format` runs oxfmt.

## Code style

- TypeScript strict mode is required.
- Use PascalCase for class names and camelCase for everything else.
- Use 4-space indentation.
- Opening braces go on the same line as the statement.
- Use double quotes for strings and mandatory semicolons.
- Avoid syntax sugar such as arrow functions, optional chaining, nullish coalescing, destructuring, spread, shorthand properties, default parameters, and computed property names.
- Every change must keep `pnpm run test` at 100% line and branch coverage.

## Pull request process

1. Create a feature branch from `main`.
2. Make focused, incremental commits.
3. Ensure `pnpm run typecheck`, `pnpm run lint`, and `pnpm run test -- --coverage` all pass.
4. Push your branch and open a pull request.
5. Wait for the GitHub Actions CI checks to pass before requesting review.

## Adding a release provider

A provider implements `UpstreamProvider` in `src/server/upstream/` (list and fetch-by-tag,
normalized onto the shared release shape), is registered in `src/server/container.ts`, and
gets its host added to the egress allowlist in `src/server/http/egress.ts` - a provider whose
host is not allowed would download nothing. Every asset URL a provider produces is checked
against that allowlist, so never offer a URL that has not passed it.

## Reporting issues

Open a GitHub issue with a clear description, reproduction steps, and the expected behavior.
Security problems go through the private process in [SECURITY.md](SECURITY.md), never a
public issue.
