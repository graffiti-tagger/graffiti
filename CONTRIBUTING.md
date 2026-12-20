# Contributing to Graffiti Tagger

Thanks for wanting to help! A few ground rules keep things smooth for everyone.

## What Graffiti is for

Graffiti helps you manage your own tags, with optional help from sources like MusicBrainz and AcoustID. The user is in the driver's seat. MusicBrainz has its own editorial rules, and they don't always match what a user wants: MusicBrainz lists the White Album as *The Beatles*, its official title, while many people prefer to tag it *The White Album*. Both are fine. Graffiti should never treat the user's choice as an error.

Check your PR against these rules:

- **The user's tags are the source of truth.** MusicBrainz and AcoustID are helpers that suggest tags. They are never the authority.
- **Graffiti doesn't dictate tag names.** Graffiti writes its own fields where Picard does, but never hides, deletes or renames tags it didn't write — every tag name is visible and configurable.
- **Health means missing mandatory tags.** The user chooses which tags are mandatory (Settings → Tag policy). A tag that differs from MusicBrainz is not a health problem. If we ever show "differs from MusicBrainz" as a problem, it is behind a setting that is off by default.
- **Show changes before writing them.** Nothing overwrites a tag the user already has without showing them the change first. Filling in a tag that is empty is fine; replacing one needs a preview or a review step.
- **Automatic modes are opt-in.** Anything that writes tags or moves files without the user looking first is off by default: processing files as soon as they are added, watch folder processing, background ReplayGain and promote, automatic refetch, submitting fingerprints to AcoustID, and anything like them. Changing such a default must not change a setting an existing user has already saved.
- **No unfinished features in the UI.** If something isn't implemented, don't show a button, tab or setting for it. Write it up in [ROADMAP.md](ROADMAP.md) instead.
- **One UI, no appearance knobs.** Don't add settings for themes, colours, density or other preferences about how the app looks. Make the one UI work well, on desktop and mobile.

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
npm ci && npm run lint && npm test && npm run build
cd backend && npm ci && npx tsc --noEmit && npm test
```

Add tests for new behaviour. Both the frontend and the backend use Node's built-in test runner (`node:test`). For mocks and fake timers use `mock` from `node:test`, or pass the dependency in (see the `timers` parameter of `startInboxWatcher`).

Backend tests that need an external tool (`ffmpeg`, `metaflac`, `fpcalc`, `rsgain`, …) skip themselves when it isn't installed, so `npm test` always runs every test file. Fingerprint tests also skip, with the reason, when `fpcalc` is installed but fails on a plain FLAC file (Debian bookworm's `fpcalc` 1.5.1 does). CI installs the tools, so everything runs there.

## Credit lives in git history

Your commits keep your name, and that's where credit lives. Please don't add personal links, badges or credits to the code or docs.

## Test images for pull requests

Each push to a pull request from a branch of this repository publishes a test image, `ghcr.io/graffiti-tagger/graffiti:pr-<number>`. The UI shows it as `pr-<number>-<commit>`. Pull requests from forks don't get one, because they can't push to the registry. Test images go to GHCR only, never Docker Hub.

To try one, run it as a separate app: give it its own port and config folder, and point it at a copy of some music rather than your library, because a test build writes tags to real files. Re-pull the image after each push to the pull request.

## Releases (maintainers)

A release is a `vX.Y.Z` tag on `main`, for example made with GitHub's "Draft a new release". The tag is the only version: CD publishes the images as `X.Y.Z` and `X.Y`, and the UI shows `vX.Y.Z`. The `version` in `package.json` is a fixed `0.0.0` placeholder; don't bump it. A release also moves `latest`, so `latest` is always the newest release. A pre-release tag such as `v0.4.0-alpha.1` publishes only `0.4.0-alpha.1` and leaves `latest` (and `X.Y`) alone. Every push to `main` publishes `edge` (unreleased work, shown in the UI as `main-<commit>`). To point `latest` back at an earlier release, run the "Point latest at a release" workflow.

## Licence

By contributing, you agree that your contributions are licensed under the project's licence, GPL-3.0 (see [LICENSE](LICENSE)).

## Be kind

Assume good intent, and keep discussion respectful.

Known issues and planned work are listed in [ROADMAP.md](ROADMAP.md), which is a good place to look for something to pick up.
