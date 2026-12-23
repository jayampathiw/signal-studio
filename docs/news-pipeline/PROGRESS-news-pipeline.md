# PROGRESS — news pipeline

The single tracker for [`end-to-end-plan.md`](end-to-end-plan.md) (v1.1, 9 Dec 2026): France Aujourd'hui (FA) and Vivere in Italia (VI).

**Rules**

- One row per step number from the plan. Status: `todo` / `doing` / `done` / `blocked`.
- Update the row in the same PR that does the work.
- A step is `done` only when its "done when" test in the plan has passed; the evidence goes in the note.
- Trends Engine steps (2.1–2.5, 3.4, 4.3) are tracked in detail in trends-engine's own [`PROGRESS.md`](https://github.com/jayampathiw/trends-engine/blob/main/PROGRESS.md). Here they get one summary row each, updated by the owner when a trends-engine step finishes.
- No copies of this file: the News Desk project reads it live from this repo.

Last updated: 2026-12-23.

## Decisions

| #   | Decision                                  | Chosen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Date       |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| D1  | Trends Engine's job for FA/VI             | Default **b**: saga + national-moment feed into the desk inbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 2026-12-09 |
| D2  | How TE hands leads to the desk            | Default **a first, b later**: Drive inbox docs, then direct `leads` writes once proven                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 2026-12-09 |
| D3  | Old tables `articles`, `trending_signals` | Default **b**: export to CSV on Drive, then drop (step 3.5, after the owner's OK)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 2026-12-09 |
| D4  | TE Notion push                            | Default: **cut for FA/VI**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 2026-12-09 |
| D5  | Where views tracking lives                | **a, Signal Studio**, with least privilege. The engine DB is the source of truth (post link and view snapshots stored on the engine side), synced to the desk `shortlist` by `signal_job_id = job.id`; no matching row → warn and skip, never insert. The worker connects to the desk DB as a dedicated `engine_writer` role (column-level grants on `shortlist` only, no INSERT/DELETE, no other tables) through one secret, `DESK_DATABASE_URL`; never the service-role key. A failed desk write is retried on the next nightly run and alerts after 2 failed nights. Page tokens stay in Signal Studio.                                             | 2026-12-09 |
| D6  | Image engine (Phase 5)                    | Decide after Phase 1 data                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | open       |
| D7  | FA face rule                              | Default: keep strict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 2026-12-09 |
| D8  | Gemini radar long term                    | Default: keep Apps Script until Phase 3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 2026-12-09 |
| —   | Alerts (step 1.5)                         | **Telegram** for events: job failed, publish error, QA fail, desk sync failed 2 nights running, token `dataAccessExpiresAt` < 14 days (once a day). Each message: page, projectRef, job id, one-line error, time in Paris/Rome + IST. **Healthchecks.io** heartbeats: `signal-worker` (every 5 min, grace 15 min) and `signal-views` (daily, grace 2 h), notified through Healthchecks' own Telegram integration. Alerts only, no success messages. A `test-alert` command sends one test message to each channel. Secrets `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `HC_PING_WORKER`, `HC_PING_VIEWS` are added to the VPS `deploy.env` by the owner. | 2026-12-09 |

## Already in place before this plan

Work done earlier that the plan builds on (dates from git history and [`../refactor/refactor-plan.md`](../refactor/refactor-plan.md)):

| Date       | What                                                                                                                                                         | Where                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 2026-09-25 | Healthchecks.io ping, Sentry, and the daily digest (Telegram / email) built, wired but inactive: no credentials were ever set                                | P4.3, `apps/worker`        |
| 2026-10-14 | First automated post to the France Aujourd'hui page; `FR` publish target                                                                                     | #13                        |
| 2026-10-30 | Scheduled posting: `approve_gate` takes `publishAt`                                                                                                          | #61, v0.1.6                |
| 2026-11-18 | Facebook reels held at `awaiting_publish_time` and posted start-to-finish at `publishAt`                                                                     | #80, #82, v0.1.13–v0.1.14  |
| 2026-12-03 | `france-aujourdhui` engine project, shorts-916 logo + label                                                                                                  | #97, v0.1.19               |
| 2026-12-06 | Finished reels (clips-overlay) render with ffmpeg + loudness; caption disclosure; Drive share links as sources; cancel mid-render                            | #100–#104, v0.1.20–v0.1.21 |
| 2026-12-06 | `vivere-in-italia` live: wrong-page checks before every post, `get_project` with a live token check (validity, expiry, `dataAccessExpiresAt`), default gates | #106, v0.1.22              |
| 2026-12-08 | True-peak limiter in the final loudness pass of both renderers (step 1.1, below)                                                                             | #108, v0.1.23              |
| 2026-12-08 | Desk `shortlist` already has `signal_job_id`, `post_url`, `published_at`; filled by hand for the 8 Dec posts (VI 18:30, VI 20:30, FA 21:00 UTC)              | desk DB                    |

## Steps

### Phase 1 — Measure

| Step | Repo          | Status  | Date       | PR   | Note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---- | ------------- | ------- | ---------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1.1  | signal-studio | done    | 2026-12-09 | #108 | Released in v0.1.23 (final pass: `loudnorm` at TP = ceiling − 1 plus `alimiter`, both renderers). Proven on the production worker 2026-12-09: review-only job `813c70e3` (VI_TEST_2026-12-09_truepeak, no publish), input clip −0.6 dBTP / −9.3 LUFS; QA passed, rendered `fb.mp4` measures −5.3 dBTP / −14.0 LUFS (≤ −1.5 dBTP).                                                                                                                                                                                     |
| 1.2  | signal-studio | blocked | 2026-12-23 | #111 | **On hold, low priority (owner, 2026-12-23).** Built and live since v0.1.24: on `delivered` the worker writes `post_url` / `published_at` to the desk `shortlist` row matched by `signal_job_id`; `ss desk-sync --days 15` backfilled the 6 linked 8–10 Dec rows. Done-when needs a new desk-linked post, and the News Desk isn't in use for FA/VI right now (2026-12-23 sync: 31 delivered in 8 days, none linked).                                                                                                  |
| 1.3  | signal-studio | blocked | 2026-12-23 | #112 | **On hold, low priority (owner, 2026-12-23).** Built and live since v0.1.24: hourly sync snapshots each desk-linked reel at 24 h and 7 d into `views_24h` / `views_7d` / plays / avg watch time / reactions / comments / shares (desk migration applied, `engine_writer` on `DESK_DATABASE_URL`). Waits on the same desk-linked post as 1.2.                                                                                                                                                                          |
| 1.4  | desk          | todo    |            |      | Backfill 7–8 Dec: post links done by hand; views come from 1.3.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 1.5  | signal-studio | done    | 2026-12-23 | #113 | Released in v0.1.24, switched on 2026-12-23: Telegram (`TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`) on failed jobs, publish errors, QA fails, reaped jobs, desk sync failing 24 h, page tokens < 14 days (daily 06:00 UTC); Healthchecks `signal-worker` (5 min / 15 min grace) and `signal-views` (1 day / 2 h) in project `signal-studio`, with HealthchecksBot's Telegram integration. `docker exec signal-studio-worker-1 ss test-alert` → sent telegram, HC_PING_WORKER, HC_PING_VIEWS; missing none; failed none. |
| 1.6  | desk          | todo    |            |      | Desk DB keep-alive note in the runbook; weekly row count in the Monday review.                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Phase 2 — Connect Trends Engine

| Step | Repo          | Status | Date | PR  | Note                                                                                       |
| ---- | ------------- | ------ | ---- | --- | ------------------------------------------------------------------------------------------ |
| 2.1  | trends-engine | todo   |      |     | Brand rows to news pillars. Detail in trends-engine `PROGRESS.md`.                         |
| 2.2  | trends-engine | todo   |      |     | Hard filters ported from the old content validator. Detail in trends-engine `PROGRESS.md`. |
| 2.3  | trends-engine | todo   |      |     | Saga flag. Detail in trends-engine `PROGRESS.md`.                                          |
| 2.4  | trends-engine | todo   |      |     | Drive inbox export. Detail in trends-engine `PROGRESS.md`.                                 |
| 2.5  | trends-engine | todo   |      |     | Start time fix. Detail in trends-engine `PROGRESS.md`.                                     |
| 2.6  | desk          | todo   |      |     | Runbook `source: trends` handling.                                                         |
| 2.7  | owner         | todo   |      |     | Gate 1 re-check, precision@10 ≥ 0.5 for both pages.                                        |

### Phase 3 — Reliability and clean-up

| Step | Repo          | Status | Date | PR  | Note                                                       |
| ---- | ------------- | ------ | ---- | --- | ---------------------------------------------------------- |
| 3.1  | desk          | todo   |      |     | Sources seen / missing line in each package.               |
| 3.2  | owner         | todo   |      |     | VI Grok radars to ~06:00 / 18:00 IST.                      |
| 3.3  | Apps Script   | todo   |      |     | Resolve Google News links.                                 |
| 3.4  | trends-engine | todo   |      |     | Gate 2. Detail in trends-engine `PROGRESS.md`.             |
| 3.5  | desk          | todo   |      |     | Export + drop `articles`, `trending_signals` (owner's OK). |
| 3.6  | desk          | todo   |      |     | Token re-authorise reminder for 20 Feb 2027.               |
| 3.7  | signal-studio | todo   |      |     | Delete old test jobs (owner's OK).                         |

### Phase 4 — Learning loop

| Step | Repo          | Status | Date | PR  | Note                                                            |
| ---- | ------------- | ------ | ---- | --- | --------------------------------------------------------------- |
| 4.1  | desk          | todo   |      |     | SQL views per page / pillar / lane / slot / source.             |
| 4.2  | desk          | todo   |      |     | First Monday review 14 Dec.                                     |
| 4.3  | trends-engine | todo   |      |     | Reel views as TE labels. Detail in trends-engine `PROGRESS.md`. |
| 4.4  | desk          | todo   |      |     | Follow-up reels for > 2x page median.                           |

### Phase 5 — Automate the reel

| Step | Repo                 | Status | Date | PR  | Note                                     |
| ---- | -------------------- | ------ | ---- | --- | ---------------------------------------- |
| 5.1  | owner                | todo   |      |     | Choose the image engine (D6).            |
| 5.2  | signal-studio        | todo   |      |     | Music library + image-sequence template. |
| 5.3  | desk                 | todo   |      |     | Desk writes image prompts.               |
| 5.4  | signal-studio + desk | todo   |      |     | One-step render, no Grok copy/paste.     |
| 5.5  | desk                 | todo   |      |     | A/B test Grok vs engine reels.           |

### Phase 6 — Scale

| Step | Repo  | Status | Date | PR  | Note                     |
| ---- | ----- | ------ | ---- | --- | ------------------------ |
| 6.1  | owner | todo   |      |     | New page checklist.      |
| 6.2  | owner | todo   |      |     | English market decision. |
