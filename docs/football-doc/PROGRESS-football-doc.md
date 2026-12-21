# PROGRESS — Football documentary pipeline (Track F)

The tracker for upgrading the engine so it can make 8–11 min **16:9 football documentaries** and **9:16 Shorts** for Underdog Football Archive (@UnderdogFootballArchive) with the `case-file` template, plus audio-only **dub mixes** (es/pt/fr) for YouTube Studio. The brief was a 6-phase external plan (Phases 0–5). The build plan, corrected against the code, is summarised below; `docs/refactor/refactor-plan.md` §10 has the one-line summary (Track F).

Last updated: 2026-12-21.

## Rules

- One row per step. Status: `todo` / `doing` / `done` / `blocked`. A step is `done` only with evidence in its note (test names, measured numbers, a PR).
- Every new manifest/project field is optional. Existing jobs (Policy File case-file, news clips-overlay, carousel) render exactly as before; the one intended change is the Ken Burns fix (D6).
- One PR per phase into `refactor`, merged on green CI. The engine never names a brand: the skin is `football-archive`, the wordmark comes from the project's `displayName`.

## Decisions (owner, planning session 2026-12-21)

| #   | Decision                                                                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Built in one pass, no pauses: a PR per phase, squash-merged on green CI.                                                                                                                                                                                                                  |
| D2  | Episode 0 end to end runs locally first. The 10-min benchmark then runs on the prod VM in a one-off container in a quiet window, capped at 3.5 GB RAM (the planned 4 GB DigitalOcean host), `REMOTION_DISALLOW_PARALLEL_ENCODING=true`, concurrency 1–2: wall-clock, peak RSS, temp disk. |
| D3  | Release `v0.1.25` at the end.                                                                                                                                                                                                                                                             |
| D4  | Create the `underdog-football-archive` project in the prod engine DB. Test jobs are review-only and never published.                                                                                                                                                                      |
| D5  | YouTube publisher changes are tested with a fake client. The live private upload and `captions.insert` wait for `YT_*_UFA` credentials with the `youtube.force-ssl` scope (open item).                                                                                                    |
| D6  | Ken Burns presets follow the longform playbook in both case-file stills and the ffmpeg `stills-kenburns` motion.                                                                                                                                                                          |
| D7  | Dubs start from the `ss render-dub` CLI and from an MCP `render_dub` tool queued on the worker.                                                                                                                                                                                           |
| D8  | Loudness tolerance is per project (`qa.lufsTolerance`; unset = today's wide warning). The football project uses 1 LU (hard fail) and a 2 s voiceless warning.                                                                                                                             |
| D9  | This file + a Track F summary in `refactor-plan.md` + a row in `PROJECT-STATUS.md`.                                                                                                                                                                                                       |
| D10 | Chunked rendering is built only if the capped benchmark shows single-pass doesn't fit or is too slow.                                                                                                                                                                                     |

## Corrections to the brief (found in the code audit)

1. `audio-mix.ts` isn't idle code, but no worker path reaches it (only `stills-kenburns` with a `musicPlan` the worker never sends). It runs at 44.1 kHz, takes voice from a concatenated video, has no `aformat` on SFX and **no true-peak limiter**; missing SFX keys only warn.
2. `case-file` has narration only: no music, no loudness pass. Only clips-overlay gets the final loudness pass.
3. The timeline has no `burnCaptions`; `SceneVisual` is a local type in `CaseFile.tsx`; the manifest's `shot.visual` is untyped.
4. Output ids are platforms (`fb`/`ig`/`yt`); case-file's aspect ratio is per job. So `captions_burned` is keyed by output id.
5. QA measures loudness with `loudnorm print_format=json` (not `ebur128`) and only warns beyond ±8 LU, on purpose.
6. There was no supplied-narration path: sources refuse audio, TTS files stay local, Whisper runs `tiny` with auto language.
7. The YouTube publisher was Shorts-only (`/shorts/` URL, category 15 "Pets & Animals"), with no paid-placement field, no caption upload.
8. Remotion is 4.0.525 with no render tuning; R2 uploads read the whole file into memory; the prod VM is 2 vCPU / 8 GB.
9. The Underdog goldens use `stills-kenburns`/`shorts-916`, and `golden:ffmpeg` re-checks stored references (it doesn't re-render).
10. The JSON schemas in `docs/schemas/` were stale (last regenerated 2026-10-30).

## Phase 0 — Schema contracts

| Step | Status | Date       | PR   | Evidence                                                                                                                                                                                                                                                                                                                                                 |
| ---- | ------ | ---------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0.1  | done   | 2026-12-21 | #115 | `manifest.v1`: `case_file.skin` / `endScreenSecs` / `clipEndBehavior`, `captions_burned` (per output id), `captions_export_srt`, `youtube{…}`; shot `narration`, `ai_label`, `sfx`, `scorebug`, `lower_third`, `motion`; `audio.music.segments`, `audio.ambience`, `lock_scene_durations`, `trim_silence`. All optional.                                 |
| 0.2  | done   | 2026-12-21 | #115 | New `tactical.v1` (`TacticalPitchPayload`, `Scorebug`): 105 x 68 m bounds, non-empty paths with rising times, strict objects, zones on the pitch, unique player ids. Manifest checks: a `tacticalPitch` visual is parsed strictly; segments name real shots in order with one source; Track F fields refused off case-file; case-file needs `case_file`. |
| 0.3  | done   | 2026-12-21 | #115 | `project.v1` `qa.lufsTolerance`, `qa.voicelessWarnSec`; `timeline.v1` `burnCaptions`, `muted`, `audioMix`, `skin`, `wordmark`, `endScreenSecs`, scene `aiLabel`/`scorebug`/`lowerThird`/`motion`/`startSec`.                                                                                                                                             |
| 0.4  | done   | 2026-12-21 | #115 | `docs/schemas/*.json` regenerated (+ `tactical.v1.json`). Tests: `tactical.v1.test.ts` (5), 7 Track F cases in `manifest.v1.test.ts`, `mcp.test.ts` "create_job dryRun refuses a tactical pitch off the 105 x 68 pitch or out of time order"; all existing schema/example tests unchanged and passing.                                                   |

## Phase 1 — Four-layer audio into case-file

| Step | Status | Date       | PR   | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---- | ------ | ---------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.1  | done   | 2026-12-21 | #116 | `render-ffmpeg/episode-mix.ts` `mixEpisodeAudio`: `aformat` 48 kHz stereo float on every branch, `DUCKING` (`threshold=0.03:ratio=8:attack=20:release=500`), beds crossfaded 2 s, two-pass `loudnorm` (`linear=true`, aim ceiling−1) + `alimiter`, `-ar 48000`, silence guard (< −60 LUFS: no gain). Test `episode-mix.test.ts`: −14.0 LUFS, 48 kHz stereo, **ducking measured 17.8 dB**. Legacy `audio-mix.ts` unchanged; new `fetchKitFiles` reports every missing kit key with the available list.                                                       |
| 1.2  | done   | 2026-12-21 | #116 | Narration placed per scene by `adelay` inside the same graph (no separate VO stem file); scene starts come from the compile (`startSec`, frame-rounded at 30 fps exactly as `CaseFile.tsx` lays scenes out).                                                                                                                                                                                                                                                                                                                                                |
| 1.3  | done   | 2026-12-21 | #116 | `compile.ts`: `startSec` per scene, `audioMix` (segments → seconds, SFX on the video clock, ambience), `muted`, `loudnorm` from the project; clip shortfall warns, holds the last frame (`StockVideo` `<Freeze>`), or fails with `clipEndBehavior: 'error'` beyond 0.5 s. 5 new compile tests.                                                                                                                                                                                                                                                              |
| 1.4  | done   | 2026-12-21 | #116 | Worker: mixed path only when a job has music `segments`, `ambience` or shot `sfx` (a plain `audio.music.mood` on case-file stays ignored, so Policy File jobs are untouched; asserted in the existing case-file test). Segments by kit key (levelled to `bed_lufs`), library mood/id (`resolveMusicBed`), or URL. render-remotion renders muted, mixes, muxes `-c:v copy`, keeps `<out>.master-audio.m4a` → uploaded as `audio-master`. Real local render (2 scenes + outro): 1920x1080 30 fps, AAC 48 kHz stereo, −14.0 LUFS, frozen clip frame confirmed. |
| 1.5  | done   | 2026-12-21 | #116 | `qa.ts` `lufsFailTolerance` (from `project.qa.lufsTolerance`) fails outside ±N LU; `voicelessWarnSec` warns past it and fails past `maxVoicelessSec`. Unset = unchanged. 2 new QA tests.                                                                                                                                                                                                                                                                                                                                                                    |
| 1.6  | done   | 2026-12-21 | #116 | `episode-mix.test.ts` "60 s, 3 scenes, 1 SFX, 1 bed + hum": −14 ±1 LUFS, true peak ≤ −1 dBTP (measured −5.5), 48 kHz stereo, muxes with h264.                                                                                                                                                                                                                                                                                                                                                                                                               |

## Phase 2 — Captions toggle, `.srt`, YouTube publisher

| Step | Status | Date       | PR   | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---- | ------ | ---------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2.1  | done   | 2026-12-21 | #117 | `captions_burned[outputId]` (default true): case-file compile sets `timeline.burnCaptions=false` → `CaseFile.tsx` skips `CaptionLayer` (words stay on the timeline for the .srt); stills-kenburns gets `noCaptionScenes` = every scene; shorts-916 gets no caption chunks. Tests: compile "burnCaptions false…", run-job episode test asserts `burnCaptions: false`.                                                                                                                                                                                                                                 |
| 2.2  | done   | 2026-12-21 | #117 | `apps/worker/src/srt.ts`: cues from the timeline's script-aligned words on the video clock (scene `startSec` + word time), breaks at sentence ends, commas after 2.5 s, pauses ≥ 0.8 s, 2 x 42 characters, 5 s; a lone leftover word borrows its neighbour; short cues held to 1.2 s without overlapping. `validateSrt` (errors: numbering, timing, overlap, > 5 s, > 2 lines, > 42 chars; warning: < 1.2 s). Stored as `jobs/<id>/rendered/<out>.<lang>.srt`, artifact `captions-srt`. 6 tests in `srt.test.ts`.                                                                                    |
| 2.3  | done   | 2026-12-21 | #117 | `publish-youtube.ts`: `paidProductPlacementDetails` always sent (default false), category from the job (`youtube.categoryId`, '15' fallback), `/watch?v=` for non-Shorts, optional `captions.insert` (multipart .srt, ≤ 20 MiB; failures reported in `status.captions`, never failing the publish), quota units in the result status (`YOUTUBE_QUOTA_UNITS`). Worker `withYoutubeExtras`: `containsSyntheticMedia` from `manifest.youtube` else `disclosure`, Short = 9:16 ≤ 180 s, .srt only with `uploadCaptionsSrt`. 3 new provider tests + 1 run-job test. Live upload waits on `YT_*_UFA` (D5). |

## Phase 3 — Supplied narration + locked dubs

| Step | Status | Date | PR  | Evidence                                                                                                                                          |
| ---- | ------ | ---- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.1  | todo   |      |     | `shot.narration` from an upload or a link (`.wav .mp3 .m4a .pcm`, raw L16 24 kHz) → 48 kHz WAV; optional edge-silence trim.                       |
| 3.2  | todo   |      |     | TTS stage uses supplied narration per shot, Kokoro otherwise; Whisper still runs (language from the project).                                     |
| 3.3  | todo   |      |     | `master-timings.json` (picture lock) + English VO stems saved.                                                                                    |
| 3.4  | todo   |      |     | `ss render-dub` + MCP `render_dub`: slot fitting (pad / `atempo` ≤ 1.12 / fail with a trim report), same beds and SFX, `dub-<lang>.m4a` + `.srt`. |
| 3.5  | todo   |      |     | Dub QA: ±100 ms of the master, loudness, no missing shots.                                                                                        |

## Phase 4 — Remotion football kit

| Step | Status | Date | PR  | Evidence                                                                                                        |
| ---- | ------ | ---- | --- | --------------------------------------------------------------------------------------------------------------- |
| 4.1  | todo   |      |     | `football-archive` palette; intro/outro wordmark from the project; end-screen safe zones in the last 15–20 s.   |
| 4.2  | todo   |      |     | `Scorebug`, `LowerThird`, `AiBadge` as pinned siblings above the zoom layer.                                    |
| 4.3  | todo   |      |     | `TacticalPitch` (pure SVG, 105 x 68, 16:9 + rotated 9:16): eased players/ball, arrows, zones, labels, scorebug. |
| 4.4  | todo   |      |     | Ken Burns presets (push ≤ 1.15, pull, micro-push 1.06, smash 1.30 in 1.5 s, eased) in case-file and ffmpeg.     |

## Phase 5 — Benchmark, memory, rollout

| Step | Status | Date | PR  | Evidence                                                                                                                            |
| ---- | ------ | ---- | --- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 5.1  | todo   |      |     | Render knobs from env (`REMOTION_CONCURRENCY`, `REMOTION_MEDIA_CACHE_BYTES`, `REMOTION_DISALLOW_PARALLEL_ENCODING`, `REMOTION_GL`). |
| 5.2  | todo   |      |     | R2 multipart upload for large files.                                                                                                |
| 5.3  | todo   |      |     | Synthetic Episode 0 (~10 min) + 9:16 Short + `es` dub, run locally with the smoke checklist.                                        |
| 5.4  | todo   |      |     | Prod benchmark in a quiet window (3.5 GB cap): time, peak RSS, temp disk; chunking decision (D10).                                  |
| 5.5  | todo   |      |     | `underdog-football-archive` project created; review-only prod render; `v0.1.25` released.                                           |

## Open items (owner)

- YouTube OAuth for @UnderdogFootballArchive with the `youtube.force-ssl` scope → `YT_CLIENT_ID_UFA` / `YT_CLIENT_SECRET_UFA` / `YT_REFRESH_TOKEN_UFA` in `deploy.env`; then a private test upload with `captions.insert`, and check **Altered or synthetic content: Yes** in YouTube Studio (`videos.list` may not echo `containsSyntheticMedia`).
- Dubs are uploaded by hand in YouTube Studio → Languages → Add language → Dub (needs Advanced Features on the channel); the Data API has no dub upload.
- Render env knobs to add to `deploy.env` once the benchmark settles them.
