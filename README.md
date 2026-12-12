<br/>
<p align="center">
  <h3 align="center"><a href="https://www.audiobookshelf.org" target="_blank">Audiobookshelf</a> - Autoconverter .m4b</h3>

  <p align="center">
    A Docker to automatically convert all your current and future Audiobooks within Audiobookshelf to the single file .m4b format.
Your need (of cause) a running instance of Audiobookshelf for this Docker to work with!
(It can run on a different host than audiobookshelf if necessary)
    <br/>
    <br/>
  </p>
</p>

## About The Project

I had a huge library of Audiobooks. Some of them were already .m4b but most of them were multiple mp3's.

I wanted to archive 3 things:
1. Convert all my mp3 only Audiobooks to .m4b but a maximum of X in parallel (to not stress the server CPU too much).
2. Automatic convert of newly added Audiobooks if they are not single file .m4b and let it check in cron style within a container.
3. Don't use 3rd party software and use the built in converter of Audiobookshelf instead. So the API of Audiobookshelf was the way to go.

https://hub.docker.com/r/cutzenfriend/abs-autoconverter

## How it works

1. Check for active `.m4b` conversion tasks on the server and calculate available slots (`MAX_PARALLEL_CONVERSIONS` minus active conversions). If the task list can't be fetched, the cycle is skipped rather than guessing, so no duplicate encodes are started
2. Determine the outcome of conversions started in earlier cycles: Audiobookshelf removes encode tasks from its task list as soon as they end, so the book is rescanned and the outcome is detected by checking the item's files — a single `.m4b` means success, still multiple files means the conversion failed. With `LOG_PROGRESS`, this happens as soon as Audiobookshelf reports the task as finished
3. Successful conversions are logged with a before/after summary (and optionally appended to a persistent log file via `CONVERSION_LOG_PATH`); failed ones increment the item's failure counter, and items that reach `MAX_CONVERSION_FAILURES` are skipped in all future cycles
4. For each configured library (supports multiple, comma-separated), fetch multi-file audiobooks via the Audiobookshelf API
5. Start `.m4b` conversions for available slots — libraries are processed sequentially and share the slot pool; already-converting and failure-blocked items are skipped
6. Encoding uses the configured `BITRATE`, or when set to `"source"`, matches each item's original audio bitrate
7. Optionally, leftover slots are used for single-file books: `CONVERT_SINGLE_FILES` re-encodes those more than 10% above the target bitrate, `CONVERT_NON_M4B` converts those that are not m4b regardless of bitrate
8. Optionally (`EMBED_METADATA`), single-file books that don't need a conversion but whose embedded tags differ from Audiobookshelf get the Audiobookshelf metadata embedded (quick embed)
9. Repeat on a cron schedule (default: every hour at minute 20). A cycle never overlaps the previous one: if it is still running, the scheduled run is skipped

## Getting Started

The easiest way is to use the docker-compose.yml in this repository. 

### Prerequisites

Before running the container please adapt the mandatory environment variables within the docker-compose.yml:

```sh
version: '3.3'
services:
  abs-autoconverter:
    image: cutzenfriend/abs-autoconverter:latest
    container_name: abs-autoconverter
    restart: unless-stopped
    environment:
      TZ: "Europe/Berlin"
      DOMAIN: "https://abs.example.com" #Please edit - mandatory
      LIBRARY_ID: "lib1-id,lib2-id" #Please edit - mandatory, comma-separated for multiple libraries
      MAX_PARALLEL_CONVERSIONS: 3 #Keep CPU power in mind. Too many conversion in parallel decrease performance on your host!
      #CRON_SETTING: #optional - default is: (20 * * * * ) - every hour at minute 20
      #RUN_ON_START: "true" #optional - run once immediately, then continue with the cron schedule
      BITRATE: "128k" #optional - default is 128k, set to "source" to match each item's original bitrate
      #DO_NOT_MERGE_M4B: "true" #optional - skip multi-file books containing any .m4b file
      #LOG_PROGRESS: "true" #optional - live encode progress and instant completion lines (admin API key)
      TOKEN: "YOUR AUDIOBOOKSHELF API TOKEN" #Please edit - mandatory
```

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `DOMAIN` | Yes | — | Audiobookshelf server URL (e.g. `https://abs.example.com`). Redirects are not followed (they would turn the encode request into a plain read), so use the final URL; if Audiobookshelf redirects, the log says where to |
| `LIBRARY_ID` | Yes | — | Audiobookshelf library ID(s). Comma-separated for multiple libraries (e.g. `lib1-id,lib2-id`) |
| `TOKEN` | Yes | — | Audiobookshelf API token of an admin user (the encode and embed tools are admin-only). Sent as an `Authorization` header, never in a URL |
| `MAX_PARALLEL_CONVERSIONS` | No | `5` | Maximum concurrent conversions. Active tasks are checked before each cycle so this limit is respected across runs |
| `CRON_SETTING` | No | `20 * * * *` | Cron expression for the check interval |
| `RUN_ON_START` | No | `false` | When `true`, runs one conversion cycle immediately at container startup, then continues with `CRON_SETTING` |
| `BITRATE` | No | `128k` | M4B encoding bitrate. Set to `"source"` to match each item's original audio bitrate |
| `BITRATE_CAP` | No | — | When set, uses the lower of the item's source bitrate and this cap (e.g. `120k`). Prevents upscaling low-bitrate books while still normalizing high-bitrate ones. Overrides `BITRATE` when set |
| `CODEC` | No | `aac` | Audio codec for encoding (e.g. `aac`, `opus`, `mp3`). Uses Audiobookshelf's default (`aac`) if not set |
| `MAX_CONVERSION_FAILURES` | No | `3` | Number of failed conversion attempts before an item is skipped. Editing the book in Audiobookshelf resets its count, a successful conversion clears it. Without `FAILURE_PERSIST_PATH`, counts also reset when the container restarts |
| `FAILURE_PERSIST_PATH` | No | — | Path to a JSON file for persisting failure counts across container restarts (e.g. `/data/failures.json`). Requires a volume mount. Entries of books deleted from Audiobookshelf are removed automatically |
| `PENDING_PERSIST_PATH` | No | `pending.json` next to `FAILURE_PERSIST_PATH` | Path to a JSON file that remembers conversions and embeds still running in Audiobookshelf, so their outcome is checked after a container restart. Defaults to the folder of `FAILURE_PERSIST_PATH`; without either, in-flight work is forgotten on restart |
| `CONVERSION_LOG_PATH` | No | — | Path to a persistent conversion log file (e.g. `/data/conversions.log`). One JSON line per completed conversion with before/after file path, codec, bitrate, channels and size. Requires a volume mount |
| `EMBED_METADATA` | No | `false` | When `true`, single-file books whose embedded tags (title, author, narrator, genre, year, series) differ from the metadata in Audiobookshelf get it embedded via Audiobookshelf's quick embed (no backup copy). Books that get converted are skipped, since the conversion embeds the metadata anyway |
| `CONVERT_SINGLE_FILES` | No | `false` | When `true`, single-file books (mp3/m4b) whose bitrate is more than 10% above the target (`BITRATE_CAP` if set, otherwise `BITRATE`) are re-encoded. Multi-file books always take priority; only leftover slots are used. Has no effect with `BITRATE=source` unless `BITRATE_CAP` is set |
| `CONVERT_NON_M4B` | No | `false` | When `true`, single-file books that are not `.m4b` (e.g. a single mp3) are converted to m4b regardless of their bitrate, encoded at the lower of their source bitrate and the target — nothing gets upscaled. Can be combined with `CONVERT_SINGLE_FILES` |
| `DO_NOT_MERGE_M4B` | No | `false` | When `true`, multi-file books containing any `.m4b` file are skipped, preventing existing M4B parts (e.g. separate episodes) from being merged into one file. Skipped books are remembered until the container restarts and don't hold up the books behind them. Does not affect single-file conversion options |
| `LOG_PROGRESS` | No | `false` | When `true`, connects to Audiobookshelf's live event feed (Socket.IO) to log encode progress at 25/50/75% with a rough ETA, and to report each finished conversion or embed immediately instead of on the next cycle. Needs an API key of an admin user; without the feed, everything else keeps working |
| `HTTP_TIMEOUT_MS` | No | `60000` | Timeout for each request to Audiobookshelf, in milliseconds, so a hanging server can't stall the app |
| `TZ` | No | `Europe/Berlin` | Container timezone |

### Persistent failure tracking (optional)

If a book keeps failing (e.g. due to bad metadata), the app will skip it after `MAX_CONVERSION_FAILURES` attempts and log a warning. Failures are detected by checking the item's files after its encode task ends — if the book still has multiple audio files, the conversion did not succeed. If Audiobookshelf rejects starting an encode (e.g. "no audio tracks"), that counts as a failed attempt too, and the slot goes to the next book; timeouts and server errors don't count, so an Audiobookshelf outage can't block books. Only conversions started by this app are tracked. By default the failure count resets when the container restarts. To persist it across restarts, mount a volume and set `FAILURE_PERSIST_PATH`:

```yaml
services:
  abs-autoconverter:
    ...
    environment:
      FAILURE_PERSIST_PATH: "/data/failures.json"
    volumes:
      - ./data:/data
```

The file records the title along with the failure count, so problem books are easy to find in Audiobookshelf:

```json
{
  "li_abc123": { "title": "My Broken Audiobook", "count": 3, "metadataKey": "9f2c41d07a1b3e58" }
}
```

To retry a skipped book, fix it and edit its metadata in Audiobookshelf: the app notices the change on the next cycle, resets the count and tries again (`metadataKey` is a fingerprint of the book's metadata used for this). No restart or file editing needed. Files written by older versions keep working and are upgraded automatically. Entries of books that were deleted from Audiobookshelf are removed on the next cycle.

With `FAILURE_PERSIST_PATH` set, conversions and embeds still running in Audiobookshelf are also remembered in `pending.json` in the same folder (or `PENDING_PERSIST_PATH`). After a restart, e.g. an image update, their outcome is checked as usual, so a finished conversion still gets its completion line and conversion log entry, and a failed one still counts.

### Conversion log (optional)

To keep a persistent record of what was converted (useful when the container log is hard to access or not persisted, e.g. in Portainer), mount a volume and set `CONVERSION_LOG_PATH`:

```yaml
services:
  abs-autoconverter:
    ...
    environment:
      CONVERSION_LOG_PATH: "/data/conversions.log"
    volumes:
      - ./data:/data
```

Each completed conversion appends one JSON line with everything for that title in one place:

```json
{"type":"encode","title":"My Audiobook","itemId":"li_abc123","startedAt":"2026-07-13T10:20:00.000Z","finishedAt":"2026-07-13T11:20:00.000Z","requestedBitrate":"64k","before":{"fileCount":12,"path":"/audiobooks/Author/My Audiobook","codec":"mp3","bitrate":"128k","channels":2,"totalBytes":412300000},"after":{"fileCount":1,"path":"/audiobooks/Author/My Audiobook/My Audiobook.m4b","codec":"aac","bitrate":"64k","channels":2,"totalBytes":201800000}}
```

For multi-file sources, `before.path` is the containing folder and `before.bitrate` the highest bitrate among the source files. `totalBytes` is the combined size of all audio files, or `null` if Audiobookshelf doesn't report a size for every file. A completion summary is also written to the container log regardless of whether `CONVERSION_LOG_PATH` is set.

Each entry also includes `bitrateMatched`: whether the resulting bitrate is within 10% of the requested one (encoders never hit the target exactly). If it is not, a warning is written to the container log as well.

With `EMBED_METADATA`, metadata embeds are logged too, with `type` set to `embed-metadata` and the fields that were updated:

```json
{"type":"embed-metadata","title":"My Audiobook","itemId":"li_abc123","startedAt":"2026-10-07T10:20:00.000Z","finishedAt":"2026-10-07T10:21:00.000Z","updatedFields":["title","narrator"]}
```

Note: completion is detected on the next cron cycle after the encode task finishes, or right away with `LOG_PROGRESS`. If the app restarts while a conversion is running, it is still logged once it finishes, as long as `FAILURE_PERSIST_PATH` or `PENDING_PERSIST_PATH` is set (see above).

### Live progress (optional)

With `LOG_PROGRESS: "true"`, the app listens to Audiobookshelf's live event feed, the same one the web UI uses, and logs each conversion as it runs:

```
[2026-12-04 10:20:00] Starting conversion: My Audiobook (12 files, 412.3 MB, 64k)
[2026-12-04 10:32:10] Encoding: My Audiobook — 25% (~36m 30s left, ETA 11:08)
[2026-12-04 10:44:25] Encoding: My Audiobook — 50% (~24m 25s left, ETA 11:08)
[2026-12-04 10:56:40] Encoding: My Audiobook — 75% (~12m 13s left, ETA 11:08)
[2026-12-04 11:09:05] Conversion completed: My Audiobook (12 file(s), mp3 @ 128k -> aac @ 64k), 412.3 MB -> 201.8 MB, 210.5 MB (51%) smaller, took 49m 5s
```

Sizes are shown when Audiobookshelf reports a size for every file. When several books were converted in one go, a summary follows once the last one is done, e.g. `All work finished: 3 converted (1.21 GB -> 0.58 GB, 630.4 MB (52%) smaller), 0 metadata embed(s), 0 failed`. Cycles with nothing to do log `Conversion cycle complete: no audiobooks to convert`.

- The ETA is a linear estimate and only a rough guide: parallel encodes speed up when others finish
- Finished conversions and metadata embeds are checked and logged as soon as Audiobookshelf reports them, instead of on the next cron cycle
- Audiobookshelf only sends progress to admin users, and the feed needs an API key (created in Audiobookshelf under Settings → API Keys). If the login is rejected, a warning is logged once and the feed stays off
- The feed is informational only: if it is unreachable, the app retries in the background and conversions keep running on the cron schedule as usual

### Single-file re-encoding (optional)

By default, only multi-file audiobooks are converted. With `CONVERT_SINGLE_FILES: "true"`, the app additionally re-encodes books that are already a single file (mp3 or m4b) but sit at a higher bitrate than you want:

- With `CONVERT_SINGLE_FILES`, a single-file book is re-encoded when its bitrate is more than 10% above the target (`BITRATE_CAP` if set, otherwise `BITRATE`)
- The bitrate is the lower of what Audiobookshelf reports and what the file size and duration give. Audiobookshelf can keep reporting the old bitrate of a file that was already re-encoded; without this, such books would be re-encoded every cycle. The log shows both figures when they disagree (`mp3 @ 64k, ABS reports 126k`)
- With `CONVERT_NON_M4B: "true"`, single-file books that are not `.m4b` (e.g. a single mp3) are converted to m4b regardless of their bitrate — useful if you want a library that contains only m4b files. Encoding uses the lower of the source bitrate and the target, so low-bitrate books are never upscaled. Both flags can be combined
- Multi-file books always take priority — single-file conversions only use leftover conversion slots
- Large libraries are scanned gradually (at most 100 bitrate checks per cycle); books that don't need conversion are remembered and only checked again when they change in Audiobookshelf. Every checked book is logged with its codec, bitrate and the decision
- Failure tracking and the conversion log work the same as for multi-file conversions

### Quick metadata embed (optional)

Many books don't need a conversion, but the tags embedded in their file are outdated — for example after fixing the metadata in Audiobookshelf. With `EMBED_METADATA: "true"`, the app compares each single-file book's embedded tags against Audiobookshelf and embeds the Audiobookshelf metadata where they differ, using Audiobookshelf's own quick embed (the file is tagged in place, without a backup copy):

- Compared fields are the ones Audiobookshelf writes when embedding: title, author, album (title and subtitle), narrator, genre, year and series. Fields that are empty in Audiobookshelf are not compared, because Audiobookshelf doesn't clear them in the file either
- Conversions take priority: a book that gets converted (e.g. via `CONVERT_NON_M4B`) is not embedded separately, since the conversion writes the metadata into the new file
- Audiobookshelf runs embeds one at a time in its own queue; at most 10 embeds from this app wait there at once. Embeds don't take conversion slots
- After an embed, the book is rescanned in Audiobookshelf and compared again, so the log only reports an embed as done once the new tags are actually in the file. If the tags still differ, it counts as a failed attempt towards `MAX_CONVERSION_FAILURES`
- Books whose tags already match are remembered, but are checked again automatically when they change in Audiobookshelf — edit a book's metadata and it gets embedded on the next scan
- Only books in their own folder are supported; a single audio file stored directly in the library folder can't be rescanned by Audiobookshelf, so it is skipped with a note in the log

## License

Released under the [MIT License](LICENSE).

## Acknowledgements

* [audiobookshelf](https://github.com/advplyr/audiobookshelf)

## Built With

Built with the latest node container as base and 2 further node modules.

* [Node-Cron](https://www.npmjs.com/package//node-cron)
* [Axios](https://www.npmjs.com/package/axios)
