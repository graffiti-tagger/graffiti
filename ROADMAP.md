# Roadmap

Known issues and gaps, roughly in order of impact. Each entry says where the problem lives in the code. If you'd like to work on one, open an issue first (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Known issues

### No authentication

The HTTP API has no login. Endpoints accept arbitrary paths, so batch processing, promote and other file operations act on any file the container can see. The README warns about this; for now, only expose the port on a trusted network. Adding authentication, and restricting file operations to the configured library, inbox and backup folders, would close this.

### Library paging loads the whole library

`GET /api/library/tracks` in `backend/src/server.ts` loads every track into memory and filters, sorts and pages in JavaScript (`backend/src/trackQuery.ts`) on every request. Fine for small libraries, slow for large ones. Filtering and sorting should move into SQL. `countTracks` and `getTracksPage` in `backend/src/db.ts` are a starting point.

### Folder browser uses the startup config

`GET /api/fs/ls` in `backend/src/server.ts` falls back to the library path read when the server started, so after changing the library path in Settings it opens the old folder until a restart. It should read the current config like the other handlers.

### Manual refetch takes the first search result

`findExactReleaseCandidate` in `backend/src/pipeline/refetchAlbums.ts` (used when refetching a single album without a stored release ID) takes the first of up to ten search results whose artist and title match, without checking the track count. For an album with several editions this can pick the wrong one. It should use the same track-count and tie checks as automatic refetch.

### Picard MusicBrainz IDs in MP3 and M4A files are not recognised

Picard writes MusicBrainz IDs to MP3 `TXXX` frames and M4A freeform atoms named `MusicBrainz Album Id`, `MusicBrainz Artist Id` and so on. The MP3 reader in `backend/src/drivers/CliTagDriver.ts` lowercases the description to `musicbrainz album id`, which nothing maps to `musicbrainz_releaseid`, so files tagged by Picard look untagged to refetch and health checks.

### A flat inbox is grouped by folder only

Refetch and batch jobs treat a folder as an album. An inbox with many albums' files in one folder is grouped by folder plus album tags for refetch, but ReplayGain album gain (`backend/src/replaygain.ts`) uses the whole folder, so it computes one album gain across several albums.

### Organize leaves empty folders and sidecar files behind

`organizeLibrary` in `backend/src/pipeline/organizeLibrary.ts` moves audio files but leaves `cover.jpg`, `.cue`, `.log` and other sidecar files, and the emptied folders, at the old location.

### Refetch reports success when every file failed

`refetchAlbums` emits `status: 'ok'` for the resolve step and a `done` event per album even when no file could be written; the UI shows the album as done. A run where every write failed should be reported as an error.

### Dropping privileges loses supplementary groups

`backend/src/privileges.ts` calls `process.setgroups([gid])`, which drops supplementary groups. A library readable only through a secondary group (common on NAS setups) becomes unreadable after startup. It should use `initgroups` for the target user.

### Jobs can't be cancelled

Batch jobs, ReplayGain batches, refetch and fix runs have no cancel endpoint or button. A long run started by mistake has to finish or the container has to restart.

### M4A files with only a track total

The M4A writer in `backend/src/drivers/CliTagDriver.ts` writes `--tracknum` from `tracknumber` and `tracktotal` together. Writing only `tracktotal` (no track number) is dropped.

### FLAC picture descriptions are lost when art is replaced

Replacing embedded art in a FLAC file (`setFlacPicture` in `backend/src/art.ts`) re-imports the pictures it keeps without their descriptions.

## Gaps

### M4B not supported

There is no `.m4b` (audiobook) handling anywhere: it isn't in any `AUDIO_EXTS` set and no tag driver handles it.

### Supported formats differ between ingest and the library scanner

Inbox ingest (`backend/src/inbox-ingest.ts`), the inbox watcher (`backend/src/watcher.ts`) and the inbox listing in `backend/src/server.ts` accept `.flac`, `.mp3`, `.ogg`, `.m4a`, `.aac`, `.wav` and `.aiff`. The library scanner (`backend/src/scanner.ts`) only indexes `.flac`, `.mp3`, `.ogg` and `.m4a`, so the other formats can be ingested but never appear in the library. The extension lists should be shared, and the formats either supported end to end or rejected at ingest.

## Testing

### Two test runners

The backend uses Node's built-in test runner for most tests and Vitest for two files (`src/__tests__/watcher.test.ts` and `src/pipeline/__tests__/coverart.test.ts`), wired together in the `test` script in `backend/package.json`. Consolidate on one.

## Future features

### Submit unmatched fingerprints to AcoustID automatically

Settings had a "Submit unmatched fingerprints" toggle, but nothing read it. A finished version would, for a track AcoustID doesn't know, submit its fingerprint with the MusicBrainz recording ID once a release is confirmed, so the next lookup finds it. It needs the user's AcoustID key, must be opt-in and off by default, and should log what it submitted.
