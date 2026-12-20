# Roadmap

Known issues and gaps, roughly in order of impact. Each entry says where the problem lives in the code. If you'd like to work on one, open an issue first (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Known issues

### No authentication

The HTTP API has no login. Endpoints accept arbitrary paths, so batch processing, promote and other file operations act on any file the container can see. The README warns about this; for now, only expose the port on a trusted network. Adding authentication, and restricting file operations to the configured library and inbox folders, would close this.

### Library paging loads the whole library

`GET /api/library/tracks` in `backend/src/server.ts` loads every track into memory and filters, sorts and pages in JavaScript (`backend/src/trackQuery.ts`) on every request. Fine for small libraries, slow for large ones. Filtering and sorting should move into SQL. `countTracks` and `getTracksPage` in `backend/src/db.ts` are a starting point.

### Folder browser uses the startup config

`GET /api/fs/ls` in `backend/src/server.ts` falls back to the library path read when the server started, so after changing the library path in Settings it opens the old folder until a restart. It should read the current config like the other handlers.

### Manual refetch takes the first search result

`findExactReleaseCandidate` in `backend/src/pipeline/refetchAlbums.ts` (used when refetching a single album without a stored release ID) takes the first of up to ten search results whose artist and title match, without checking the track count. For an album with several editions this can pick the wrong one. It should use the same track-count and tie checks as automatic refetch.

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

There is no `.m4b` (audiobook) handling: it isn't in `SUPPORTED_AUDIO_EXTS` (`backend/src/audioFormats.ts`) and no tag driver handles it, so ingest refuses it.

## Testing

### Two test runners

The backend uses Node's built-in test runner for most tests and Vitest for two files (`src/__tests__/watcher.test.ts` and `src/pipeline/__tests__/coverart.test.ts`), wired together in the `test` script in `backend/package.json`. Consolidate on one.

## Future features

These were removed because they were unfinished: a setting or endpoint that looked like it worked but did nothing. Each entry says what a finished version would do.

### Backups before tag writes, and a trash for deletes

Settings had a "Backup folder" ("Originals copied here before any tag write"), but nothing ever copied a file there. A finished version would copy a file to the backup folder before the first tag write, art change or rename, keep a few versions, and let you restore one from the library view. Deleting from the library would move files to a trash folder instead of unlinking them, with a way to empty it. Both folders need a size limit and a cleanup policy, and the delete safety checks in `backend/src/libraryDelete.ts` would have to allow them again.

### Checking MusicBrainz credentials from Settings

Settings showed "Test connection" and "Authorize OAuth…" buttons with no handlers, and "connected as …" whenever a username was typed. A finished version would check the username and password against MusicBrainz when you save them and show whether they work, and support OAuth if a feature needs it (submitting data, collections).

### Using a MusicBrainz mirror

Settings had a server and port for MusicBrainz, but the backend always calls `https://musicbrainz.org` (in `backend/src/pipeline/musicbrainz.ts`, `backend/src/pipeline/refetchAlbums.ts` and `backend/src/server.ts`). A finished version would read one base URL from the config everywhere, and skip the public server's one-request-per-second limit for a mirror you run yourself.

### Inbox clustering

`POST /api/inbox/cluster` moved loose inbox files into a new folder, but nothing in the UI called it. Since refetch, ReplayGain and batch jobs treat a folder as an album, a finished version would group loose files into album folders for you, by their album and album artist tags (or by a MusicBrainz match), and show the proposed folders before moving anything.

### WAV, AIFF and AAC support

The inbox used to accept `.wav`, `.aiff` and `.aac`, but no tag driver can read or write them and the library scanner skips them, so they always failed. Ingest now refuses them. Supporting them means a tag driver for each (ID3 chunks in WAV and AIFF; raw AAC has no tag container, so it would need remuxing to M4A), and adding them to `SUPPORTED_AUDIO_EXTS` in `backend/src/audioFormats.ts` and `src/components/audioFormats.js`.

### Custom tag mappings per format

The tag schema stored a native key per format (`nativeKey`), whether a tag can hold several values (`multi`) and whether it is standard in that format (`standard`), but no driver used them: the mapping is hard-coded in `backend/src/drivers/CliTagDriver.ts` and `backend/src/tagKeys.ts`. A finished version would let the drivers read and write tags through the schema, so a custom tag added in Settings is written to the right frame or atom in every format. The database still has the `multi_json`, `standard_json` and `native_json` columns. Custom tag groups (`PUT`/`DELETE /api/tags/schema/groups`) and deleting vocabulary values were API-only and were removed with it; they belong in the same Settings work.

### Cover-art detection for OGG and M4A

`hasEmbeddedArt` in `backend/src/pipeline/process.ts` only checks FLAC and MP3 and returns true for everything else, so library health always counts an OGG or M4A file as having a cover, and the pipeline never fetches art for one. A finished version would read embedded pictures from OGG (`METADATA_BLOCK_PICTURE`) and M4A (`covr`), so health and art fetching work the same for every format.

### Fixing files in bulk

This is a major feature and needs design before code. Today you fix albums one at a time (Fix, Refetch from MusicBrainz, the tag editor). A bulk version would let you pick many albums, or a health problem across the whole library, and apply one fix to all of them. Open questions: how to preview hundreds of changes before writing, how to handle albums where the fix doesn't apply, how to stop a run part way, and how to undo it (see the backups entry above).

### Submit unmatched fingerprints to AcoustID automatically

Settings had a "Submit unmatched fingerprints" toggle, but nothing read it. A finished version would, for a track AcoustID doesn't know, submit its fingerprint with the MusicBrainz recording ID once a release is confirmed, so the next lookup finds it. It needs the user's AcoustID key, must be opt-in and off by default, and should log what it submitted.

### Import from symlinked files in the inbox

A file in the inbox that is a symlink to somewhere outside the library and inbox (a music folder on another drive, say) is refused for every operation: the inbox list and the folder watcher leave it out and note it once in the event log, and the API answers "Symlinks that point outside the library and inbox are not supported". A finished version would import such a file by copying only: read the link target, copy it into the inbox or straight into the library as a real file, and tag and run ReplayGain on the copy. It would never write tags or ReplayGain to the link target, move it, or delete it, and would show these files in the inbox list as copy-only.

### Several versions of the same album

Keeping two releases of one album, such as the original CD and a remaster, in the library. In MusicBrainz a remaster is usually its own release (its own `MUSICBRAINZ_ALBUMID`) in the same release group, but it normally shares the original's recording IDs. Two things stop this today:

- The import duplicate check (`findLibraryDuplicate` in `backend/src/pipeline/process.ts`) matches on the recording ID alone, so the second version goes to review as "the same recording is already in the library". It should count as a duplicate only when the recording is already in the library on the same release. The same recording on another release would just be noted ("another version of this is in your library").
- The default path template (`%albumartist%/%album% (%date%)/…`) gives both versions the same folder when they share an album title and date, so the second import is refused because the files already exist. Picard leaves this to the naming script, usually by adding the release's disambiguation comment (`%_releasecomment%`), date or format. A finished version would offer a variable like that in Graffiti's path template, and perhaps use it by default only when the comment is not empty.
