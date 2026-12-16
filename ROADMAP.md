# Roadmap

Known issues and gaps, roughly in order of impact. Each entry says where the problem lives in the code. If you'd like to work on one, open an issue first (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Known issues

### Promote can overwrite existing library files

`promoteFiles` in `backend/src/pipeline/promote.ts` moves files with `fs.rename`, falling back to `fs.copyFile` for cross-device moves. Both silently replace a file that already exists at the destination. This matters more now that the inbox watcher and background batch jobs promote automatically. Path review (`backend/src/pipeline/organizeLibrary.ts`) already refuses to overwrite; promote should do the same and report a conflict instead.

### No authentication

The HTTP API has no login. Endpoints accept arbitrary paths, so batch processing, promote and other file operations act on any file the container can see. The README warns about this; for now, only expose the port on a trusted network. Adding authentication, and restricting file operations to the configured library, inbox and backup folders, would close this.

### Library paging loads the whole library

`GET /api/library/tracks` in `backend/src/server.ts` loads every track into memory and filters, sorts and pages in JavaScript (`backend/src/trackQuery.ts`) on every request. Fine for small libraries, slow for large ones. Filtering and sorting should move into SQL. `countTracks` and `getTracksPage` in `backend/src/db.ts` are a starting point.

### Delete removes refused paths from the index

`POST /api/library/delete` in `backend/src/server.ts` calls `removeTracksByPaths` with every requested path, including paths it refused (outside the configured folders) or failed to delete. Those tracks disappear from the library view while the files stay on disk. The handler already builds a `toRemoveFromDb` list (deleted files plus files that no longer exist) but never uses it.

### Folder browser uses the startup config

`GET /api/fs/ls` in `backend/src/server.ts` falls back to the library path read when the server started, so after changing the library path in Settings it opens the old folder until a restart. It should read the current config like the other handlers.

### Mandatory ReplayGain tags never count as present

Tag policies in `config.tagSettings` use the logical keys `rg_track_gain`, `rg_track_peak`, `rg_album_gain` and `rg_album_peak`, but `tags_json` stores what's in the file: `replaygain_track_gain` and so on. `computeHealth` in `backend/src/pipeline/health.ts` looks the policy key up directly in `tags_json`, so a ReplayGain tag marked mandatory always counts as missing and the track can never reach 100% health. The MusicBrainz ID policies had the same problem until they were renamed to `musicbrainz_*`. Either rename the ReplayGain keys the same way (with a config migration, as `readConfig` does for `mb_*`) or have `computeHealth` translate logical keys to stored keys.

## Gaps

### M4B not supported

There is no `.m4b` (audiobook) handling anywhere: it isn't in any `AUDIO_EXTS` set and no tag driver handles it.

### Supported formats differ between ingest and the library scanner

Inbox ingest (`backend/src/inbox-ingest.ts`), the inbox watcher (`backend/src/watcher.ts`) and the inbox listing in `backend/src/server.ts` accept `.flac`, `.mp3`, `.ogg`, `.m4a`, `.aac`, `.wav` and `.aiff`. The library scanner (`backend/src/scanner.ts`) only indexes `.flac`, `.mp3`, `.ogg` and `.m4a`, so the other formats can be ingested but never appear in the library. The extension lists should be shared, and the formats either supported end to end or rejected at ingest.

## Testing

### Two test runners

The backend uses Node's built-in test runner for most tests and Vitest for two files (`src/__tests__/watcher.test.ts` and `src/pipeline/__tests__/coverart.test.ts`), wired together in the `test` script in `backend/package.json`. Consolidate on one.

### Tool-dependent tests skip on Linux

`backend/src/__tests__/helpers.ts` hard-codes macOS Homebrew paths (`/opt/homebrew/bin/...`) for `metaflac`, `ffmpeg`, `fpcalc`, `vorbiscomment` and the other tools. On Linux, including CI, which installs the tools under `/usr/bin`, the tests that need them skip instead of running. The helpers should find the tools on `$PATH` or take overrides from environment variables, as `CliTagDriver.m4a.test.ts` already does with `TEST_FFMPEG` and `TEST_ATOMIC_PARSLEY`.
