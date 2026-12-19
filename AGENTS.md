# AGENTS.md - @openclaw/libterminal

## Purpose

`@openclaw/libterminal` provides shared TypeScript terminal protocol, streaming,
browser, Node.js, and Worker primitives.

Keep this repository small, portable, and explicit. Terminal protocol and stream
behavior are public compatibility surfaces, not implementation details.

## Repository

- GitHub: `https://github.com/openclaw/libterminal`
- npm: `https://www.npmjs.com/package/@openclaw/libterminal`
- Default branch: `main`
- Runtime: Node.js `^22.18.0 || >=24.11.0`
- Development toolchain: Node.js `^22.18.0 || ^24.11.0 || >=26.0.0`
- Package manager: `pnpm`; use the version declared by the repository
- Human contribution guide: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Security policy: [`SECURITY.md`](SECURITY.md)

Read the nearest scoped `AGENTS.md` before changing files below this directory.
Edit `AGENTS.md` directly; do not add `CLAUDE.md` aliases.

Keep pnpm on the maintained 11.x JavaScript release line until Dependabot can
bootstrap pnpm 12's native binary through its network proxy. Keep `packageManager`
and the CI/release setup versions aligned.

## Architecture Boundaries

- Treat exported types, protocol messages, event ordering, error shapes, and
  cancellation behavior as public API.
- Keep protocol definitions runtime-neutral.
- Keep browser and Worker entry points free of Node.js built-ins and Node-only
  transitive imports.
- Keep Node.js process and stream integration out of browser and Worker paths.
- Preserve backpressure, ordering, teardown, and cancellation semantics across
  runtime adapters.
- Prefer additive protocol changes. Breaking protocol or export changes require
  explicit maintainer approval and a changelog entry.
- Do not add compatibility aliases or fallback behavior without a named shipped
  contract and a removal plan.

## Workflow

Install dependencies:

```bash
pnpm install
```

Use repository scripts instead of invoking underlying tools directly:

```bash
pnpm build
pnpm test
pnpm check
pnpm run check:release
```

Run the smallest relevant test while iterating. Run `pnpm check` before handoff
for code, protocol, test, package, or workflow changes.

## Change Rules

- Keep changes focused. Do not mix unrelated cleanup into a feature or fix.
- Omit explanatory source comments, including prose-only JSDoc. Use clear names
  and test invariants such as the WebSocket close-reason limit and browser
  recovery.
- Preserve documentation files, legal notices, shebangs, required type tags,
  and compiler, build, lint and coverage directives. Keep comments whose text
  a tool or fixture consumes. Remove blank lines and trailing spaces left by
  the deleted comments.
- Update tests for behavior changes and regression fixes.
- Update `CHANGELOG.md` under `Unreleased` for user-visible, compatibility,
  security, or operational changes.
- Keep cross-runtime behavior covered when a change can affect more than one
  runtime.
- Do not edit generated output or dependency lockfiles by hand.
- Never commit credentials, private paths, private hosts, or unredacted logs.
- Use conventional commit and pull request titles such as `fix(protocol): ...`.

## Temporary Checkouts And Guest Images

- Create each temporary checkout, guest image, or qualification tree under one
  task-owned root from `mktemp -d`, named `<repo>-<purpose>.XXXXXX`.
- Delete a root as soon as its result is recorded and no queued run, publisher,
  or resume step still names it. Record the result, not the tree.
- If you must keep a root, record its path and its consumer in the campaign
  state. Delete it when that consumer finishes.
- Before you create a tree or guest larger than about 5 GB, check free space on
  that volume. If free space would fall below 50 GB, first delete your own
  finished roots. If that is not enough, stop and report.
- Measure reclaimed space with `df` before and after. `du` overcounts APFS
  clones.

## Review And Release

- Before handing off non-trivial changes, follow the [P0–P3 review rule](CONTRIBUTING.md#independent-review).
- Verify every accepted review finding against the actual code and tests.
- Releases are tag-driven from `main` through `.github/workflows/release.yml`.
- Never publish locally or add long-lived npm tokens to repository settings.
