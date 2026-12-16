# Contributing to Graffiti Tagger

Thanks for wanting to help! A few ground rules keep things smooth for everyone.

## Talk first for anything big

Open an issue or discussion before starting a large feature, a refactor, or a change to how the project is built, packaged or released. Wait for a maintainer to agree on the approach before you start. It saves you from writing work that can't be merged. Small fixes can go straight to a PR.

## Keep PRs small and focused

One feature or fix per PR. Smaller PRs get reviewed faster. Open your PR from a feature branch in your fork, not from your fork's `main`.

## Project infrastructure stays the project's

Don't change image names, registries, CI/CD publishing, repository URLs, project naming or branding. Don't point anything at a personal account or registry. If you think something here should change, open an issue to discuss it.

## Don't break existing installs

People run Graffiti Tagger on their own servers and update by pulling a new image. Changes to config keys, environment variables, ports, volumes or file layout need a migration or backwards compatibility, and should be called out in the PR description.

## Respond to review

Please stay reachable for questions on your PR. If a PR goes quiet, maintainers may adapt it or merge part of it themselves.

## Pass CI

Lint, type-check, tests and build must pass:

```bash
npm ci && npm run lint && npm run build
cd backend && npm ci && npx tsc --noEmit && npm test
```

Add tests for new behaviour.

## Credit lives in git history

Your commits keep your name, and that's where credit lives. Please don't add personal links, badges or credits to the code or docs.

## Test images for pull requests

Each push to a pull request from a branch of this repository publishes a test image, `ghcr.io/graffiti-tagger/graffiti:pr-<number>`. The UI shows it as `pr-<number>-<commit>`. Pull requests from forks don't get one, because they can't push to the registry. Test images go to GHCR only, never Docker Hub.

To try one, run it as a separate app: give it its own port and config folder, and point it at a copy of some music rather than your library, because a test build writes tags to real files. Re-pull the image after each push to the pull request.

## Releases (maintainers)

A release is a `vX.Y.Z` tag on `main`, for example made with GitHub's "Draft a new release". The tag is the only version: CD publishes the images as `X.Y.Z` and `X.Y`, and the UI shows `vX.Y.Z`. The `version` in `package.json` is a fixed `0.0.0` placeholder; don't bump it. Every push to `main` also publishes `latest`, shown in the UI as `main-<commit>`.

## Licence

By contributing, you agree that your contributions are licensed under the project's licence, GPL-3.0 (see [LICENSE](LICENSE)).

## Be kind

Assume good intent, and keep discussion respectful.

Known issues and planned work are listed in [ROADMAP.md](ROADMAP.md), which is a good place to look for something to pick up.
