# Contributing to R3 Code

R3 Code is an unofficial fork of [T3 Code](https://github.com/pingdotgg/t3code) that adds Bots. **Pull requests are welcome**: bug fixes, features, and ports such as Windows support. The maintainer, [@rohit3a](https://github.com/rohit3a), decides what merges.

The root [CONTRIBUTING.md](../CONTRIBUTING.md) is T3 Code's policy for T3 Code. It does not apply to R3 Code; this file does.

## Where to send things

- **Pull requests:** open them on `rohit3a/t3code` against the `feat/bots-v1` branch. Never open them on `pingdotgg/t3code`.

  ```sh
  gh pr create --repo rohit3a/t3code --base feat/bots-v1
  ```

  This repository is a GitHub fork, so `gh` may pick `pingdotgg/t3code` as the default. Run `gh repo set-default rohit3a/t3code` once in your checkout.

- **Issues:** use [rohit3a/t3code issues](https://github.com/rohit3a/t3code/issues) for anything R3-specific: Bots, R3 builds, installs or updates.
- **Stock T3 Code bugs:** if it also happens in official T3 Code, report it [upstream](https://github.com/pingdotgg/t3code). It reaches R3 Code through the regular upstream sync.
- **Big changes:** for a new subsystem, a port, or anything touching many upstream files, open an issue first, so the shape can be agreed before you build it.

## Build and run from source

Use Node 26.13.1 and pnpm.

```sh
git clone https://github.com/rohit3a/t3code.git r3code && cd r3code
git switch feat/bots-v1
pnpm install
cp .env.example .env                    # optional: turns on T3 Connect, as in releases
T3CODE_APP_FLAVOR=r3 pnpm dev:desktop   # the R3 desktop app, built from source
```

Release builds take T3 Connect's public settings from upstream's `.env.example`, so R3 Code signs in to T3 Connect like official T3 Code.

Without `T3CODE_APP_FLAVOR=r3`, the dev scripts run stock T3 Code. The installed R3 Code keeps its data in `~/.r3-code` and serves on port 3774, so it runs next to an installed T3 Code, which uses `~/.t3` and port 3773. Never point R3 at T3 Code's data. If your shell exports `T3CODE_HOME=~/.t3`, as T3 Code's own terminals do, unset it first.

## Keep upstream merges clean

R3 Code follows T3 Code's nightly releases, so a change that conflicts with upstream costs every future sync. [docs/BOTS_UPSTREAM_SYNC.md](../docs/BOTS_UPSTREAM_SYNC.md) describes the sync and release flow.

- Put R3 logic in R3-owned files where you can:
  - `apps/server/src/bots/`, `apps/server/src/r3/`, `apps/web/src/components/bots/`, `apps/desktop/src/r3/`;
  - the `r3` modules in `packages/contracts` and `packages/shared`;
  - `scripts/r3-*`.
- When you must touch an upstream file, keep the change small and call it out in the PR.
- Don't change upstream's database migrations. R3 state lives in its own `bots.sqlite`.
- Don't hard-code official T3 identity: port 3773, `com.t3tools.t3code`, `T3 Code.app`. The compatibility gate fails on these.

## Checks before a PR

Run these from the repo root:

```sh
node scripts/check-changed.ts origin/feat/bots-v1   # format, lint, knip, typecheck, tests for what you changed
pnpm run bots:compat                                # R3's fork-isolation and compatibility gate
node scripts/i18n-check.ts                          # UI strings and translations
```

New UI strings need translations. Run `vp run i18n:generate` in `apps/web`, then fill in every locale.

This fork doesn't run GitHub Actions, so a pull request gets no automatic CI. The maintainer runs the checks before merging. Say in your PR which checks you ran, and on which OS.

## Legal

The source is MIT-licensed; see [LICENSE](../LICENSE). By contributing, you agree your contribution is released under the same license. "T3 Code" and its branding belong to T3 Tools, Inc. ([TRADEMARK.md](../TRADEMARK.md)). Don't add T3 logos or present R3 Code as official T3 Code.
