# Graffiti Tagger

![Graffiti Tagger Logo](graffiti-tagger.png)

**Self-hosted music library management. You manage your tags; MusicBrainz and AcoustID help when you ask them to.**

Add music, fingerprint it, look it up on MusicBrainz, review the result, and commit clean files to your library. All in one workflow. Your tags stay the source of truth: MusicBrainz is a helper, not the target. Has a very modern web-based user interface.

---

## What it does

Most music taggers make you do the work. Graffiti Tagger runs an automated pipeline that handles the tedious parts and only asks for your input when it genuinely needs it.

Drop in a file, a ZIP, or a Bandcamp link. The pipeline checks file integrity, identifies tracks by acoustic fingerprint, looks up metadata from MusicBrainz, flags duplicates, and embeds cover art. If there's one confident match, it fills in tags the file is missing (it doesn't replace ones you already have) and writes the MusicBrainz and AcoustID IDs. If there are multiple candidates or gaps in the data, it surfaces a review screen so you can pick the right release and adjust anything before it touches your files.

The dashboard gives you library health at a glance — incomplete metadata, suspicious tags, format breakdown, genre distribution, catalog timeline, with one-click fixes for common issues.

---

## Features

- **Three ways to add music** — paste a URL (Bandcamp, direct CDN links, ZIP archives), upload from your machine, or browse a server-side inbox folder
- **Acoustic fingerprinting** via Chromaprint/AcoustID — identifies tracks even without any existing tags
- **MusicBrainz lookup** — suggests artist, album, release, and track metadata for you to accept or ignore
- **Cover art detection and embedding**
- **Duplicate detection** — flags tracks already in your library before tagging, and copies of a track within an album (same number and title, " (1)"-style file names, same stored fingerprint); you pick the copy to keep, the others go to a holding folder
- **Per-track tag editing** — review and override any field before writing
- **Tag policy configuration** — mark fields as mandatory, optional, or ignored to match your standards
- **Library browser** — tree view (artist → album → track) and a Grid of every track for filtering and bulk tag edits
- **Library health reports** — albums missing the tags you marked mandatory, with suggested fixes
- **Format support** — FLAC, MP3, M4A, OGG

---

## Requirements

- [Docker](https://www.docker.com/) and Docker Compose

The Docker image bundles everything it needs (`ffmpeg`/`ffprobe`, `fpcalc`, `metaflac`, `vorbiscomment`, `AtomicParsley`, `rsgain`; MP3 tags are written in Node). Nothing has to be installed on the host. Only when running outside Docker do you need those tools on your `$PATH` (or set their paths under Settings → Backend Tools).

For M4A writes outside Docker, use AtomicParsley 20240608 or newer. Older versions can crash or corrupt files when writing long reverse-DNS tags such as MusicBrainz IDs; back up affected files before retrying.

---

## Quick start

**1. Clone and configure**

```bash
git clone https://github.com/graffiti-tagger/graffiti.git
cd graffiti
cp .env.example .env
```

Edit `.env` to set your library path, inbox directory and port:

```env
MUSIC_DIR=/path/to/your/music
INBOX_DIR=/path/to/staging/folder
HOST_PORT=3001
```

They are mounted in the container at `/music` and `/inbox`, which are the defaults for the library and inbox paths. `HOST_PORT` is the port on your machine that serves the UI (default `3001`). `PORT` in `.env` is only used when running the backend outside Docker for local development.

The image is published to both Docker Hub and the GitHub Container Registry, and either works:

- Docker Hub: `graffititagger/graffiti-tagger` (the default in `docker-compose.yml`)
- GHCR: `ghcr.io/graffiti-tagger/graffiti`

Tags: `latest` is the newest release, `X.Y.Z` and `X.Y` pin a release, and `edge` is the newest unreleased work on `main` (for testing; it may change the database in ways an older release can't read).

**2. Start the app**

```bash
docker compose up -d
```

**3. Open the UI**

```
http://localhost:3001
```

---

## How to use it

### Adding music

Go to the **Inbox** tab. You have three options:

- **URL** — paste a direct link to an audio file, ZIP archive, or Bandcamp page and hit Download
- **Upload** — drag and drop files or archives from your computer
- **Server inbox** — if your server already has files staged in the configured inbox folder, browse and select them here. Use **Add all** on any folder (or **Add all in this folder (recursive)**) to import every audio file beneath it, subfolders included, in one click

Tick **Run in background** (or use **Process all in background** in the Inbox view) to hand a batch to the server: it identifies and tags, scans ReplayGain per album, and promotes to the library without the UI open. Tracks needing review stay in the inbox. Otherwise files are queued and processed interactively. A progress indicator shows each pipeline stage as it runs.

### Reviewing results

When the pipeline completes cleanly, tracks are tagged and moved to your library automatically.

When it needs your input — multiple MusicBrainz matches, missing release info, low-confidence fingerprint — the track appears in the **review queue**. You'll see ranked candidates with confidence scores. Pick the right one, adjust any fields, and confirm. Bulk actions let you apply the same release to all tracks in an album at once.

### Browsing your library

The **Library** tab offers a **tree view**: a hierarchical artist → album → track browser with search and an **Albums below 100% health** filter.

The **Grid** tab is a table of every track, one column per tag. Filter with chips (contains, is, is not, starts with, is empty, is not empty, differs within album, and presets such as "Fails a health check"), search all tags, and pick and order columns; filters and columns are remembered. Click a cell or use the keyboard to edit, with suggestions from values already in your library. Filling an empty tag writes straight away; a change that replaces a value waits for a per-file review. Tick rows to set one tag on all of them.

Click any album to see its tags, health status, and available actions. Selecting an artist or album edits tags in bulk.
The health filter shows albums whose rounded average track health is below 100%; albums without a health score are excluded. Artist counts and bulk edits still cover the whole artist.

**Auto-refetch unhealthy albums** processes albums with at least one track below 100% health. It applies album metadata and cover art from the first highest-scoring exact artist/album match with the same track count and a MusicBrainz search score strictly above the chosen threshold. This search score differs from the track/fingerprint match shown in manual search and is not identity confidence. Albums without a qualifying match are skipped with a reason; use **Start new run** to retry them with a different threshold. MusicBrainz search HTTP 503 responses are retried after 1, 3 and 5 seconds before skipping. Existing per-tag local preferences are respected.

**Audit file tags** compares each file against the database without writing. Review discrepancies and errors before choosing **Repair differing files**, which writes the stored values and verifies them.

**Review file paths** lists indexed files that do not match the current path template, using database tags and the same path rules as inbox promotion. Slashes in tag values become `+` rather than directory separators; slashes in the template separate directories. The track number padding setting applies to both; an embedded total (such as `3/11`) is omitted from the path. When lowercase extensions are disabled, the existing extension case is preserved. Select files to move after reviewing their destinations. Existing files are never overwritten; refresh the list if tags or settings change. When every audio file in a folder moves to the same new folder, the folder's other files (cover art, `.cue`, `.log`, `.m3u` and so on) move with them, and the old folder is removed once empty. If the audio is split across folders, or some stays behind, or a file of the same name is already at the destination, those other files stay where they are and the event log says why.

For large libraries, run the path review directly in the container instead of sending the full list through the browser:

```bash
docker compose exec --user 1000:1000 graffiti node dist/organize-library-cli.js --dry-run
docker compose exec --user 1000:1000 graffiti node dist/organize-library-cli.js --apply
```

The dry run lists proposed moves and totals without changing files or the database. It estimates destinations from indexed tags, but does not check whether moves will succeed (for example, if a destination already exists). Apply reads all indexed tracks in bounded pages, then moves them a folder at a time (so other files follow their album as above), reports individual errors, and never overwrites existing files. Both commands exit nonzero on errors. Avoid scans, tag edits, and other library operations while applying, and back up your library and database first. The example uses the Compose defaults for `PUID` and `PGID`; adjust `--user` to match your app's user. Outside Docker, build the backend with `npm --prefix backend run build`, then run `node backend/dist/organize-library-cli.js --dry-run` or `--apply` as the app's user with the same `GT_CONFIG_DIR`, `GT_DATA_DIR`, and library paths.

### Library health

The **Dashboard** surfaces albums with incomplete or inconsistent metadata. Each flagged item shows what's wrong and offers a quick-fix action. **Fix all** runs the fix flow across every flagged album in one batch. More serious issues link through to the full review flow.

Any issue can be ignored, with an optional reason: **Ignore…** on the issue in the Health list, the album drawer, the Fix dialog or the Library album page. An ignored issue counts as passing everywhere (scores, the Health percentage and badge, the Dashboard, the Library and the Grid's "Fails a health check"). It is hidden unless **Show ignored issues** is on, where it can be un-ignored. An ignore holds while the issue's facts stay the same: if they change (another track is now the copy, say), the issue shows again. Ignores survive rescans and follow a track when it moves. An album check can be ignored on the album as a whole with **Keep ignoring it when files are added, moved or retagged**: it then stays ignored whatever the files become, and follows the album when a write renames it. It is ticked by default for surplus and missing tracks; for the other album checks (copies, album gain) it starts unticked, so a new copy or a changed gain shows again. The album page keeps an ignored issue in view, muted, with **Undo**.

Two album checks work from the tags alone (release IDs, track and disc numbers and totals), with nothing looked up. **Missing tracks** names the track numbers of the release the files agree on that have no file ("Missing 2 of 9: tracks 4, 7"); it is for information. **Surplus tracks** names files beyond that release: files of another release in the same folder (the mix is spelled out, as in "9 files from the 2007 9-track release, 1 from the 2003 5-track release"), a number beyond the total, more files than the total, or a release track ID twice. For each surplus file you choose: **Keep it**, **Move out…** to the holding folder (after confirming), or **Retag…** with its own release. Two editions in folders of their own are checked separately. Both checks can be turned off in Settings.

Where a folder mixes releases, **Split by release…** gives each release of the album one folder of its own: the one your path template gives it. The whole album is planned together, so no folder ends up mixing releases. File names and tags stay as they are. A release already alone in a folder keeps it. If that folder is taken (by another release of the album, or by files of another release already there), the release gets its year added ("Album (2003)"), or its number of tracks, or the start of its MusicBrainz release ID, or a number, and the preview says so. Nothing goes into the duplicates holding folder or the inbox. Every move is shown first and nothing moves until you confirm; a name already taken is never replaced, and that file stays. Folder images and other files (.cue, .log) stay with the release with the most files, or can also be copied to the other folders. If the template gives the releases the same folder, Path review will suggest moving them back together until the template tells them apart (for example with `%date%`).

A file that fails the full decode is shown by cause, in plain words: whether the audio itself is affected, and what to do. The decoder's own line stays under **Details**. Causes where the audio is intact (junk before or after the FLAC stream; damaged metadata blocks; no MD5) can be **Repaired** for FLAC files: the audio frames are kept byte for byte, and each file is decoded before and after; if the decoded audio differs at all, the file is left as it was. Repair never removes tag data, and when in doubt it refuses: everything from an ID3v2 tag at the start up to the stream is kept as it is, tag blocks at the end of the file (APEv2, ID3v1, Lyrics3, ID3v2) byte for byte, and the only bytes ever removed after the audio are zeros. Anything else around the stream may be tag data, so the preview refuses it and says why. A decode error caused by such a block shows as **Non-standard tags (audio intact)**, with a **Convert tag formats…** button for those files. If your Tag formats setting keeps such blocks on FLAC files, the advice says no action is needed and the decode error does not count against the track's health. Metadata repairs only correct length fields and the last-block flag: every block but a seek table or padding is kept byte for byte (a seek table is dropped or replaced only when it reads strictly as one, with STREAMINFO's total known), and a damaged tag block, picture, application block or cue sheet refuses the repair, as does metadata that can't be accounted for block by block, and a repaired file's blocks, tags and pictures must read back as intended, by metaflac and by Graffiti's own readers, before it replaces the original. Damaged or missing audio (a file cut short, frames that fail their checksum) means replace or re-rip. **Salvage (loses audio)** is an option for FLAC files with no other copy: whole frames are kept, damaged ones become silence and a cut-short file ends at its last whole frame (the one cut-off frame after it is removed; anything else there refuses); the preview names how much audio is lost and where. Every repair is previewed and confirmed, runs as a job, and does exactly what its preview showed or nothing: a file whose bytes changed since the preview is refused. Symbolic links, hard-linked and read-only files are refused. The original is kept in the holding folder (always for a salvage or rebuilt metadata; an option, on by default, for other repairs).

### Settings

Under **Settings** you can:

- Configure paths to your CLI tools (if not on `$PATH`)
- Set tag policies — which fields are mandatory vs. optional
- Adjust library and inbox paths

---

## Configuration

Settings (tag policies, tool paths, library and inbox paths) are stored in `config.json` in the `/config` volume and are editable through the UI. The library index (SQLite) lives in the `/data` volume. Environment variables `GT_LIBRARY_PATH` and `GT_INBOX_PATH` set the initial path defaults. `PUID`/`PGID` (and optional `UMASK`) make the app run as that user/group so files written to `/music` and `/inbox` have the right ownership for other services; `/config` and `/data` are chowned to match on start.

### How files are written

Graffiti never edits an audio file in place. Every tag or art change is written to a new file next to the original, checked, and then renamed over it, so a crash or full disk can't leave a half-written file. The file is also locked while it is written, so two changes to the same file can't collide.

If your library holds hard links to files elsewhere (for example a download folder you keep seeding), an edit replaces only the library's copy. The other link keeps the original, unchanged file, so seeding keeps working; the two copies then use their own disk space.

---

## HTTP API (scripting and automation)

The backend is a plain JSON HTTP API under `/api/*`, the same one the UI uses, so you can drive it from `curl`, cron jobs or other tools. There is **no authentication**: only expose the port on a trusted network. Paths are paths *inside the container* (e.g. `/inbox/Album/01.flac`, `/music/...`). Errors return `{ "error": "..." }` with a 4xx/5xx status. A request with a missing field or a value of the wrong type gets `400` and an error naming the field (e.g. `body/paths must be array`).

The examples below assume `http://localhost:3001`.

### Use case 1: Hands-off ingest (upload → process → promote)

Fire-and-forget pipeline that survives closing the client.

```bash
# 1. Put files in the inbox (audio files or .zip, multipart) ...
curl -F "file=@album.zip" http://localhost:3001/api/inbox/upload
# ... or let the backend download a URL (streams progress as SSE)
curl -N -X POST -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/album.zip"}' http://localhost:3001/api/inbox/add-url

# 2. List what is in the inbox
curl http://localhost:3001/api/inbox

# 3. Start a batch job on audio files (tag lookup, ReplayGain, promote to library) -> 202 + job
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paths":["/inbox/Album/01.flac","/inbox/Album/02.flac"],"replaygain":true,"promote":true}' \
  http://localhost:3001/api/inbox/batch

# 4. Poll it until stage is "done", "error" or "cancelled"
curl http://localhost:3001/api/inbox/batch/<id>

# Stop it: files already done stay done, nothing more is promoted
curl -X POST http://localhost:3001/api/jobs/<id>/cancel
```

A job exposes `stage` (`queued`, `processing`, `replaygain`, `promoting`, `done`, `error`, `cancelled`), `cancelling` (a cancel was asked for and the job is stopping), `total`, `processed`, `ready`, `promoted`, `needsReview` (tracks left in the inbox for manual review) and `failed`. `GET /api/inbox/batch` lists jobs; `DELETE /api/inbox/batch/<id>` dismisses a finished one.

### Use case 2: Step-by-step inbox processing

Every endpoint takes audio file paths, not folders. `process` and `replaygain` start a job and answer `202 {jobId, job}` at once; follow it with `GET /api/jobs/<id>/events` or the job stream (use case 6). The others answer with JSON when they finish.

| Endpoint | Purpose |
|---|---|
| `POST /api/inbox/process` `{paths}` | Run the processing pipeline (a job; its events are each file's steps) |
| `POST /api/inbox/apply-tags` `{path, tags}` | Write tags to an inbox file |
| `POST /api/inbox/replaygain` `{paths}` | Compute ReplayGain as a job, one album gain per album (folder plus album artist and album tags, split by MusicBrainz release ID). At most two rsgain runs at once; others wait. `POST /api/library/replaygain` takes the same body for library files, plus `album: true` to run once over every track Health counts as the album (album artist and album, whatever the folder or release ID); if the album gain still differs after, the job ends `done` with a `warning` saying why |
| `POST /api/inbox/promote` `{paths, copy?}` | Move files into the library (`copy`: files to copy instead, leaving the original in the inbox) |

### Use case 3: Keep the library index and quality up to date

```bash
curl -X POST http://localhost:3001/api/library/scan        # incremental index refresh (202, a job; counts in its result)
curl -X POST http://localhost:3001/api/library/rebuild     # full rebuild (202, a job)
curl http://localhost:3001/api/library/rebuild/status
# fix and health-issues take audio file paths, not folders
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paths":["/music/Artist/Album/01.flac"]}' http://localhost:3001/api/library/fix   # re-run pipeline (202, a job)
curl -X POST http://localhost:3001/api/library/recompute-health
curl -X POST -H 'Content-Type: application/json' \
  -d '{"paths":["/music/Artist/Album/01.flac"]}' http://localhost:3001/api/library/health-issues
```

### Use case 4: Read library data and tags (export, reporting)

```bash
curl http://localhost:3001/api/library/tracks              # every indexed track
# Grid filters: where is a JSON list of {key, op, value}; op is contains, is, isNot,
# startsWith, empty, notEmpty, differs (within the album folder) or unhealthy
curl -G http://localhost:3001/api/library/tracks --data-urlencode 'where=[{"key":"genre","op":"empty"}]' --data-urlencode 'search=saltwater'
curl "http://localhost:3001/api/library/values?key=albumartist&q=ark"   # a tag's values with track counts
curl http://localhost:3001/api/library/tree                # artists, with album and track counts
curl "http://localhost:3001/api/library/tree/albums?artist=A"           # one artist's albums
curl "http://localhost:3001/api/library/tree/tracks?artist=A&album=B"   # one album's tracks and their tags
curl "http://localhost:3001/api/library/tree/search?q=glass"            # artists, albums and titles matching
curl "http://localhost:3001/api/tags?path=/music/A/B/01.flac"
curl -X PUT -H 'Content-Type: application/json' -d '{"title":"New title"}' \
  "http://localhost:3001/api/tags?path=/music/A/B/01.flac"
```

### Use case 5: Metadata lookups and cover art

| Endpoint | Purpose |
|---|---|
| `POST /api/library/musicbrainz/search` `{artist?, album?}` | Search MusicBrainz releases |
| `POST /api/library/musicbrainz/lookup` `{paths}` | Release candidates for an album: fingerprint matches and the album's own release (202, a job; its events say which track and step it is on) |
| `POST /api/library/musicbrainz/preview` `{releaseId, paths, matches?}` | Each file's current and proposed tags for one release (read-only) |
| `POST /api/library/musicbrainz/apply-tags` `{writes, prefsToSet?, prefsToClear?}` | Write the tags chosen in the release picker |
| `GET /api/art?path=` / `GET /api/art/list?folder=&sampleTrack=` | Read embedded or folder cover art |
| `GET /api/art/fetch?releaseId=&releaseGroupId=&size=` | Fetch front cover from the Cover Art Archive (release, then release group); returns the image. Embed it via `POST /api/art/embed` |
| `POST /api/art/embed` `{trackPaths, mimeType, data or fromFilePath, pictureType?, onlyMissing?}` | Embed cover art in FLAC, MP3, Ogg Vorbis or M4A files (`data`: base64 image; `fromFilePath`: an image in the library or inbox). Replaces pictures of that type only; `onlyMissing` skips tracks that have one (checked under the file's lock). A track whose pictures can't be read is left alone and listed in `unreadable`. M4A holds a front cover only: it replaces the first covr image and keeps the others. Returns `{embedded, skipped, unreadable?}` |
| `DELETE /api/art/embed` `{trackPaths}` | Remove embedded cover art |
| `POST /api/art/album` `{trackPaths, pictureType?}` | An album's art track by track: which tracks lack it, the different images the others carry, the folder's images, and tracks whose format can't hold the type |
| `GET /api/art/candidates?releaseId=&releaseGroupId=&group=` | The Cover Art Archive's images for a release; when it has none, the release group's |
| `GET /api/art/caa?release=&image=&size=` | One Cover Art Archive image |
| `POST /api/art/search` | Releases found on MusicBrainz by `artist` and `album` (`year` and `trackCount` rank them), each with its Cover Art Archive images or its release group's. Writes nothing |
| `POST /api/art/fetch-missing` `{trackPaths, releaseId, releaseGroupId?}` | After a match is accepted: the release's front cover into the tracks without one (Settings: "Add cover art when a match is accepted") |
| `POST /api/art/file` `{folder, data, filename?, mimeType?, replace?}` / `DELETE /api/art/file` `{filePath}` | Save or delete a folder image. Without `filename`, the Folder image name setting is used. An existing file is only replaced with `replace: true` (409 otherwise) |

### Use case 6: Long-running jobs (list and cancel)

Batch jobs, processing, Fix, refetch, ReplayGain (album, inbox and library), scans, rebuilds, removing ignored tags, the tag audit, organizing (path review moves), Re-check, decode repairs, the release picker's MusicBrainz lookup and integrity runs each run as a job. Their endpoints (`/api/inbox/process`, `/api/inbox/replaygain`, `/api/library/fix`, `/api/library/replaygain`, `/api/library/refetch-albums`, `/api/library/remove-ignored-tags`, `/api/library/scan`, `/api/library/audit-tags`, `POST /api/library/path-review`, `/api/integrity/recheck`, `/api/integrity/repair`, `/api/library/musicbrainz/lookup`) answer `202 {jobId, job}` at once, or 409 with the running `job` when another job holds the same files. What the request used to return is the job's `result` once it is `done`. A batch job's id is its job id; `GET /api/library/rebuild/status` and `GET /api/library/replaygain/batch` include `jobId`.

No request is held open while a job runs: a browser opens only 6 connections per server over HTTP/1.1, and long requests would hold up page loads. The UI follows every job on one stream.

```bash
curl http://localhost:3001/api/jobs                    # running and recent jobs
curl http://localhost:3001/api/jobs/<id>               # one job, with the paths it holds
curl http://localhost:3001/api/jobs/<id>/events?after=0   # its events (each with a seq), and the job
curl -N http://localhost:3001/api/jobs/stream          # SSE: {type:"jobs"} first, then {type:"job"} changes and {type:"event"} events of every job
curl -X POST http://localhost:3001/api/jobs/<id>/cancel   # 202; 409 if it has finished
```

A job has `kind`, `label`, `status` (`running`, `cancelling`, `cancelled`, `done`, `failed`), `warning` when it finished but did not fully do what it was for, `done` and `total` (counted in `unit`: files, albums…). A cancel stops between files: a running tool (ffmpeg, fpcalc, metaflac reads) is stopped and network requests are aborted, but a file being written (tags, cover art, ReplayGain) is always finished first. Refetch finishes the album it is writing. The event log records the cancel and how far the job got.

Two jobs never work on the same files at once: starting a job on files (or a folder) that a running job holds answers `409` with the running `job`. A batch job leaves those files out instead and lists them in `skipped`. Only one scan or rebuild, and one library ReplayGain run, runs at a time.

### Use case 7: Configuration and health checks

```bash
curl http://localhost:3001/api/tools/status    # are ffmpeg, fpcalc, etc. available?
curl http://localhost:3001/api/settings        # read config
curl -X PUT -H 'Content-Type: application/json' -d @config.json http://localhost:3001/api/settings
curl "http://localhost:3001/api/fs/ls?path=/music"   # browse folders
```

Destructive endpoints: `POST /api/library/delete`, `POST /api/library/remove-ignored-tags`, `DELETE /api/art/file`. Double-check `paths` before scripting them.

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Known issues and planned work are listed in [ROADMAP.md](ROADMAP.md).

---

## License

GPL-3.0. See [LICENSE](LICENSE).
