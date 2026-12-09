# Facebook news pipeline + Trends Engine: end-to-end plan

Version 1.1, 9 Dec 2026 (18:40 IST; adds sections 0b-0d). For: France Aujourd'hui (FA) and Vivere in Italia (VI), built so a 3rd page can be added later.
Based on: today's live checks (Drive, Supabase, Signal Studio, scheduled runs), the Trends Engine `STATUS.md` (8 Dec), "facebook-news-pipeline — How It Works" (3 Dec) and the 8 Dec flow review.

Progress against this plan is tracked in [`PROGRESS-news-pipeline.md`](PROGRESS-news-pipeline.md).

---

## 0. The short version

- **What works today:** radars (Grok, Gemini) → Drive inbox → scheduled desk run (package + Supabase log) → you make the reel in Grok → Claude renders in Signal Studio → you approve → it posts in the slot. The first scheduled run (9 Dec AM) worked: 1 VI package, FA slot left empty on purpose, 7 reports and 10 leads logged.
- **What's missing for "end-to-end":**
  1. **Trends Engine isn't connected** to the desk at all (own Supabase, no output the desk reads).
  2. **Nothing measures results** (no views, no post confirmation), so nothing learns.
  3. **The reel step is manual** (Grok copy/paste).
  4. **No alerts** when something fails (radar, desk run, render, post).
- **Biggest risk:** building more collection before measurement. Without views data you can't tell whether Trends Engine (or any source) makes better reels. Measurement comes before the clever parts.
- **Order:** Phase 1 (measure) and Phase 2 (connect Trends Engine) first, then 3 (reliability), 4 (learning loop), 5 (automate the reel), 6 (scale to a new page).

---

## 0b. Where the work lives (decided 9 Dec)

- **No new coordinator repo or project.** A coordinator repo would mostly hold documents and add a third codebase to keep in sync. The **News Desk Claude project** already coordinates the daily work.
- **Don't restart from the old `facebook-news-pipeline` repo.** It is archived, its secrets are deleted and its `apps/news` code is gone, so reviving it means rebuilding most of it.
- **Each piece of work goes into the repo that owns it:**

| Repo / place                             | Work from this plan                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **signal-studio** (Claude Code)          | Phase 1: peak limiter, post confirmation, views tracking (24 h / 7 d), failure alerts; Phase 5: music library and image-sequence template  |
| **trends-engine** (Claude Code)          | Phase 2: brand rows (VI from lifestyle to news), hard filters, saga flag, Drive inbox export, start-time fix; Gate 2 and your STATUS steps |
| **Gemini radar** (Apps Script)           | Resolve Google News links (3.3)                                                                                                            |
| **News Desk project** (Claude)           | Runbook updates, desk runs, Monday review, Supabase views for the review                                                                   |
| **Desk Supabase `nnxtvbolhuvihlpwppbj`** | Stays as the desk database (research_reports, leads, shortlist, calendar_events)                                                           |

- **One progress file:** keep a single `PROGRESS - news pipeline.md` (step number from this plan, status, date, notes) and upload it to the News Desk project. Update it as each step is done.

## 0c. What happens to the old facebook-news-pipeline

- **Stays archived on GitHub as it is.** Nothing runs, nothing is deleted.
- **Its job is covered by other tools:** the Gemini radar reads Google News, Grok watches X, Trends Engine covers national trends.
- **Use it as a parts bin only:** copy out the RSS feed list, the content validator rules (used in step 2.2) or the scoring rules if needed. Don't build on it.
- **Its 2 old tables** (`articles`, `trending_signals`): export to CSV as a backup, then archive or drop (step 3.5).
- **Its Supabase project stays:** the new desk tables live there now.

## 0d. When are we "good to go"?

Finishing Trends Engine alone is **not** enough. Trends Engine is a **side source** (multi-day national stories); most reels come from Grok and the Gemini radar. "Good to go" (fully working flow) needs all 3:

1. **Signal Studio measurement fixes** (Phase 1), so views are saved and you can see what works. **Do this first.**
2. **Trends Engine connected** to the Drive inboxes on time (Phase 2).
3. **An image engine** (Phase 5), so you no longer paste every brief into Grok.

---

## 1. Target system (what "done" looks like)

```
SOURCES                COLLECT                    DESK                     PRODUCE              PUBLISH         MEASURE + LEARN
X (Grok radar)  ─┐
Google News     ─┼─► Drive inbox docs ──► Scheduled desk run ──► Grok brief ──► Reel ──► Signal Studio ──► Facebook ──► views 24h/7d
 (Gemini radar)  │   (one format)          (Claude, 2x a day)    (later: image          (logo, label,   (slot,          │
Google Trends   ─┤        ▲                 picks, verifies,      engine + music)        QA, approval)   publishAt)      ▼
 + Wikipedia     │        │                 logs to Supabase                                                       Supabase (desk DB)
 (Trends Engine)─┘   Trends Engine export                                                                           │
Meta AI (Sunday) ─►  (saga + national moments)                                                                      ▼
                                                                                         Monday review ◄──── per source, pillar, slot
                                                                                         → rewrites briefs, TE brand keywords, prompts
```

**Definition of done (end-to-end):**

1. A story that breaks or trends by **06:00 / 17:30 IST** is in a desk package by **07:30 / 19:00 IST**, verified, with a Grok brief and caption.
2. Every approved reel posts **in its slot**, and its **post link, views at 24 h and 7 d** land in Supabase automatically.
3. Every lead carries its **source** (grok, gemini, trends, meta), so each source's hit rate (leads → posts → views) can be measured.
4. A **weekly review** updates the research briefs, the Trends Engine brand keywords and the prompts from real numbers.
5. **Any failure** (radar missing, desk run error, render QA fail, post fail, token close to expiry) sends you an alert within 1 hour.
6. **Manual steps left:** your approval of each reel, and (until Phase 5) the Grok step.

---

## 2. What exists today (9 Dec)

| Part                                     | State          | Notes                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Grok X radars**                        | Working        | FA 4x a day; VI 13:30 and 19:30 IST, to be moved to about 06:00 and 18:00 IST. Grok sometimes says "saved" when it isn't.                                                                                                                                                                                            |
| **Gemini radar (Apps Script)**           | Working        | Google News RSS + free Gemini, 05:45/17:45 (FA) and 05:50/17:50 (VI) IST. Its Google News links can't be opened by the desk's fetch tool; the desk falls back to web search.                                                                                                                                         |
| **Meta AI**                              | Manual, Sunday | By decision.                                                                                                                                                                                                                                                                                                         |
| **Desk runs**                            | Working        | 06:53 and 18:23 IST, package only, runbook on Drive, logs to Supabase `research_reports`, `leads`, `shortlist`.                                                                                                                                                                                                      |
| **News Desk Claude project**             | Working        | Instructions, 2 page cards, runbook, brand kit, plans, handoff.                                                                                                                                                                                                                                                      |
| **Signal Studio**                        | Working        | Projects `france-aujourdhui`, `vivere-in-italia`; clips-overlay; final_review gate; publishAt. **No peak limiter** (QA fails on loud Grok audio). **No views tracking, no post confirmation, no failure alerts.**                                                                                                    |
| **Desk Supabase** `nnxtvbolhuvihlpwppbj` | Working        | Free tier. Was paused once before (Sept–Dec), so a pause is a real risk. Old tables `articles` (last row 28 Sep) and `trending_signals` (27 Sep) are frozen.                                                                                                                                                         |
| **Trends Engine**                        | Partly working | Own Supabase (Mumbai, separate account). Daily Trending Now CSV + Wikipedia for US/FR/IT, scoring, labels. Daily run green 3x on GitHub but starts 9–12 h late. Weekly 168 h run fails on the 5% duplicate check. Gate 2 open. **No output reaches the desk.** VI brand row was seeded when VI was a lifestyle page. |
| **Old facebook-news-pipeline**           | Retired        | Repo archived, secrets deleted, `apps/news` deleted. Useful parts to reuse: the regex content validator (absolute/policy/warning rules), title dedup and clustering.                                                                                                                                                 |
| **Image engine**                         | Not chosen     | Flow-MCP (home PC, about 90% built) or Higgsfield (connected, paid credits).                                                                                                                                                                                                                                         |

---

## 3. Decisions to make first (defaults in bold)

| #   | Decision                                      | Options                                                                                                                                              | Default if you don't choose                                                                                                                                                                                                                   |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Trends Engine's job for FA/VI**             | a) main story source; b) **saga + national-moment feed into the desk inbox** ; c) none                                                               | **b.** Trending Now lists national search terms (celebrities, sport, big events), not local rescues. Its value is spotting stories that trend for several days (your Aug analysis: sagas drive views) and national moments (pillars 3, 6, 7). |
| D2  | **How TE hands leads to the desk**            | a) **Drive inbox docs** `FA_trends_<date>_<HHmm>`; b) write straight into the desk Supabase `leads`; c) shared view across the two Supabase projects | **a first, b later.** a needs zero desk changes (runs already read every FA_/VI_ doc). b gives cleaner data once it's proven. c is fragile across 2 accounts.                                                                                 |
| D3  | **Old tables `articles`, `trending_signals`** | a) connect TE to them; b) **export to CSV on Drive, then drop**; c) leave them                                                                       | **b.** Nothing reads or writes them, and the free tier has a 500 MB cap.                                                                                                                                                                      |
| D4  | **TE Notion push**                            | keep / **cut for news pages**                                                                                                                        | **Cut for FA/VI** (the desk uses Drive). Keep only if The Policy File needs it.                                                                                                                                                               |
| D5  | **Where views tracking lives**                | a) **Signal Studio nightly job** (it already holds the page tokens with `read_insights`); b) TE; c) Apps Script                                      | **a.** Tokens should stay in one place.                                                                                                                                                                                                       |
| D6  | **Image engine (Phase 5)**                    | Flow-MCP / Higgsfield / keep Grok                                                                                                                    | **Decide after Phase 1 data** (cost per reel vs views).                                                                                                                                                                                       |
| D7  | **FA face rule**                              | keep strict / align with VI                                                                                                                          | **Keep strict** until FA data says otherwise.                                                                                                                                                                                                 |
| D8  | **Gemini radar long term**                    | keep Apps Script / move into TE as a "google_news" source                                                                                            | **Keep** until Phase 3; moving it is only worth it if TE runs reliably on time.                                                                                                                                                               |

---

## 4. The plan, step by step

Each step has: **who** (You / Claude Code = your repo sessions / Desk = News Desk project / Me = this setup work), **effort**, and a **done when** test.

### Phase 1: Measure (this week), highest value

Without this, nothing else can be judged.

| #   | Step                                                                                                                                                                                                                                                                  | Who         | Effort     | Done when                                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------- | --------------------------------------------------------------- |
| 1.1 | **True-peak limiter** in Signal Studio after loudness normalisation, target about -1.5 dBTP. Add a test with a loud file.                                                                                                                                             | Claude Code | 0.5 day    | A file at -0.5 dBTP passes QA after render.                     |
| 1.2 | **Post confirmation**: when a scheduled job reaches `delivered`, write `post_url` and `published_at` to the desk `shortlist` row (match on `signal_job_id`).                                                                                                          | Claude Code | 0.5 day    | Tonight's posts fill both fields with no manual step.           |
| 1.3 | **Views tracking**: nightly job (about 02:00 UTC) reads each reel posted in the last 8 days with `read_insights` and writes `views_24h`, `views_7d` (and plays, avg watch time, reactions, comments, shares if available) to `shortlist`. Migration adds the columns. | Claude Code | 1–1.5 days | Duino, Immacolata and Savoie (8 Dec) show 24 h and 7 d numbers. |
| 1.4 | **Backfill** 7–8 Dec posts (already done for post links; views come from 1.3).                                                                                                                                                                                        | Desk        | 10 min     | All posted rows have numbers.                                   |
| 1.5 | **Failure alerts**: Signal Studio sends a push/email (or Healthchecks ping) on job `failed`, publish error, or token `dataAccessExpiresAt` < 14 days.                                                                                                                 | Claude Code | 0.5 day    | A forced failure sends an alert.                                |
| 1.6 | **Supabase keep-alive check**: confirm the desk DB can't pause (daily writes from desk runs keep it active); add a weekly row count check to the Monday review.                                                                                                       | Desk        | 10 min     | Noted in runbook.                                               |

### Phase 2: Connect Trends Engine to the desk (this week and next)

| #   | Step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Who                        | Effort  | Done when                                                                  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------- | -------------------------------------------------------------------------- |
| 2.1 | **Update TE brand rows** `france_aujourdhui` and `vivere_in_italia` to the new pillars, keywords and skip lists (copy from the page cards and research briefs). VI is still set up as lifestyle.                                                                                                                                                                                                                                                                                                                                       | Claude Code                | 0.5 day | `te show` for VI lists news-type terms, not lifestyle.                     |
| 2.2 | **Port the hard filters** from the old pipeline's content validator into TE (child victim, sexual violence, politics, suicide method, mafia/court). Drop these before export.                                                                                                                                                                                                                                                                                                                                                          | Claude Code                | 0.5 day | A test list of 20 bad terms is filtered.                                   |
| 2.3 | **Saga flag**: mark a term that appears in the top list on 3+ of the last 5 days (Trending Now or Wikipedia). TE already has the daily history.                                                                                                                                                                                                                                                                                                                                                                                        | Claude Code                | 0.5 day | Flag shows on a known multi-day story.                                     |
| 2.4 | **Export step** after `score`: write one Google Doc per page to the Drive inbox, `FA_trends_<YYYY-MM-DD>_<HHmm>` / `VI_trends_...` (Paris/Rome time), with the standard 5-line header (`FA REPORT` / `source: other` / `run:` / `window: last 24 hours (Google Trends + Wikipedia)` / `items:`), then the top 10–15 candidates: term, what it is about (1 line), why it's rising, days trending (saga flag), Wikipedia evidence, 1–2 news links, pillar guess, flags. Use a Google service account with access to the 2 inbox folders. | Claude Code                | 1 day   | A doc appears in both inboxes and the next desk run lists it under inputs. |
| 2.5 | **Fix the start time**: trigger `trending-daily` with `workflow_dispatch` from an outside scheduler (e.g. cron-job.org) at about 00:00 and 11:30 UTC (05:30 / 17:00 IST), or re-enable the home-PC task `TrendsEngineDaily` as the main runner.                                                                                                                                                                                                                                                                                        | Claude Code + You          | 0.5 day | 5 days in a row, the doc is in the inbox before 06:30 and 17:45 IST.       |
| 2.6 | **Desk runbook update**: add `source: trends` handling (treat as tips; saga-flagged terms go to the watch list and to pillars 3/6/7); log as `research_reports.source = 'other'` or add `'trends'` to the check (1 migration).                                                                                                                                                                                                                                                                                                         | Me / Desk                  | 1 h     | Next package shows TE items checked or dropped with reasons.               |
| 2.7 | **Gate 1 re-check for news**: label 30 FA and 30 VI candidates against the new pillars ("could this become a reel on our page?").                                                                                                                                                                                                                                                                                                                                                                                                      | You (+ Desk drafts labels) | 1 h     | precision@10 ≥ 0.5 for both pages, else rework 2.1 before relying on it.   |

### Phase 3: Reliability and clean-up (next week)

| #   | Step                                                                                                                                                                                          | Who                           | Effort     | Done when                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ---------- | -------------------------------------------------------------- |
| 3.1 | **Radar health check** in each desk run: list which sources are missing for this run (no Grok doc in 14 h, no Gemini doc, no TE doc). Already in the old VI instructions; add to the runbook. | Me / Desk                     | 30 min     | Package starts with a "sources seen / missing" line.           |
| 3.2 | **Move the VI Grok radars** to about 06:00 and 18:00 IST; new Grok project "VI news reels".                                                                                                   | You                           | 30 min     | VI Grok docs arrive before the desk runs.                      |
| 3.3 | **Resolve Google News links** in the Gemini Apps Script (follow the redirect once and save the real article URL next to it).                                                                  | Claude Code / Me              | 0.5 day    | Gemini docs show real URLs; desk run notes stop mentioning it. |
| 3.4 | **TE Gate 2**: 7 green daily runs, Healthchecks grace widened, GitHub minutes measured. (Your STATUS steps 1–3.)                                                                              | Claude Code                   | per STATUS | Gate 2 closed.                                                 |
| 3.5 | **Archive old tables** (D3): export `articles` and `trending_signals` to CSV on Drive, then drop (after your OK).                                                                             | Me                            | 30 min     | Tables gone, CSVs on Drive.                                    |
| 3.6 | **Token expiry reminder**: both page tokens' data access ends **7 Mar 2027**. Re-authorise by **20 Feb 2027**.                                                                                | Me (scheduled reminder) + You | 10 min     | Reminder exists.                                               |
| 3.7 | **Delete old Signal Studio test jobs** (after your OK).                                                                                                                                       | Me                            | 10 min     | Job list clean.                                                |

### Phase 4: Learning loop (from 14 Dec, weekly)

| #   | Step                                                                                                                                                                                                                   | Who            | Effort     | Done when                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ---------- | -------------------------------------------------------------------------- |
| 4.1 | **Supabase views for the review**: per page, per pillar, per lane, per slot, per source (grok / gemini / trends / meta): leads → shortlisted → posted → median views 24 h / 7 d.                                       | Me (SQL views) | 0.5 day    | One query answers "which source and pillar gave the best reels this week". |
| 4.2 | **Monday review** (Desk): apply the keep/switch rules (VI: after 14 and 28 reels; FA: per subcategory after 6 reels), rewrite both research briefs (watch list, current test, keywords), suggest radar prompt changes. | Desk           | 1 h a week | First review on 14 Dec.                                                    |
| 4.3 | **Feed results back into TE**: use real reel views as labels for the TE candidates that became reels (better than hand labels for Gate 5); update TE brand keywords from the review.                                   | Claude Code    | 0.5–1 day  | TE scoring uses post results.                                              |
| 4.4 | **Follow-up reels**: for a reel above 2x the page median, the desk proposes a follow-up 5–10 days later.                                                                                                               | Desk           | in runbook | First follow-up proposed.                                                  |

### Phase 5: Automate the reel (after 2–3 weeks of data)

| #   | Step                                                                                                                                                                | Who                | Effort   | Done when                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | -------- | ------------------------------------------------------------- |
| 5.1 | **Choose the image engine** (D6): compare cost per reel and quality on 2 test stories per page. Flow-MCP needs the home PC on; Higgsfield bills credits per call.   | You + Me           | 1 day    | Decision written down.                                        |
| 5.2 | **Signal Studio music library + image-sequence template** (Phase B): build a reel from 6–8 images + text overlays + a track from music.json, with Ken Burns motion. | Claude Code        | 3–5 days | Signal Studio renders a 30 s reel from images alone.          |
| 5.3 | **Desk writes image prompts** instead of a Grok brief (scene list stays the same) and sends them to the engine.                                                     | Me / Desk          | 0.5 day  | Package includes image jobs.                                  |
| 5.4 | **One-step render**: images ready → Signal Studio job → frames to you → approve. The Grok step is gone.                                                             | Claude Code + Desk | 1–2 days | A full reel goes from package to approval with no copy/paste. |
| 5.5 | **A/B test**: Grok reels vs engine reels for 2 weeks (views, watch time). Keep the better one.                                                                      | Desk               | 2 weeks  | Decision from data.                                           |

### Phase 6: Scale (when FA and VI meet their keep rules)

| #   | Step                                                                                                                                                                                                                                                                   | Who      | Done when                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------- |
| 6.1 | **New page checklist**: page card; Signal Studio project (token, logo, label, disclosure); Drive folders (inbox, brief, media shared by link, music, metrics); Gemini radar `PAGES` entry; Grok radar; TE brand row; Supabase page check (1 migration); runbook slots. | You + Me | First reel posted on the new page. |
| 6.2 | **English market** (AU/CA/US): TE already collects US.                                                                                                                                                                                                                 | You      | Decision on market.                |

---

## 5. Data contracts (keep these stable)

**Radar / TE doc in the inbox (all sources):**

```
<PREFIX> REPORT
source: grok | gemini | gemini-calendar | meta-daily | meta | other(trends)
run: <YYYY-MM-DD HH:mm, Paris or Rome time>
window: <last N hours (...)>
items: <n>
1. <headline in page language> | <what, 2 lines English> | <place> | <event time> | <links> | <pillar> | <confidence> | <flags>
...
```

- Name: `<PREFIX>_<source>_<YYYY-MM-DD>_<HHmm>` (local time). Folder: the page inbox.

**Desk Supabase (`nnxtvbolhuvihlpwppbj`):**

- `research_reports`: one row per inbox doc (source check: grok, gemini, gemini-calendar, meta-daily, meta, other; add `trends` in 2.6 if wanted).
- `leads`: one row per verified candidate; `source` tells where it came from; status new / confirmed / rejected / shortlisted / used.
- `shortlist`: one row per chosen story; `signal_job_id`, `post_url`, `published_at` (1.2), `views_24h`, `views_7d` (1.3).

**Signal Studio job:** clips-overlay, outputs ["fb"], publish ["facebook"], gates ["final_review"], projectRef `<PREFIX>_<date>_P<n>_<name>`, publishAt = slot with local offset.

---

## 6. Risks and how to catch them

| Risk                                       | Sign                                                                                       | Guard                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Building collection before measurement** | More sources, no idea which works                                                          | Phase 1 first; every lead has a `source`.                                                                                                                                     |
| **TE adds noise, not reels**               | Desk drops most TE items                                                                   | Gate 1 re-check (2.7); if precision stays low after 2 weeks, keep TE for sagas only or stop the export.                                                                       |
| **FA supply is thin**                      | Empty FA slots (9 Dec AM: 0 stories passed; child-victim and freshness rules dropped most) | Watch the empty-slot rate; if above 30% after 2 weeks, add FA sources (SDIS/PGHM/préfecture accounts in the Grok radar, regional RSS in Gemini) rather than loosen the rules. |
| **Same theme twice in a row**              | e.g. two dog rescues back to back on VI                                                    | Desk already flags it; add a "last 3 posts" check to the runbook.                                                                                                             |
| **Free-tier pauses / limits**              | Supabase paused, GitHub minutes, Gemini quota                                              | Daily writes keep DBs active; measure GitHub minutes (3.4); Gemini script retries and saves an error doc.                                                                     |
| **Silent failures at night**               | A 02:00 IST post fails, seen at 08:00                                                      | Alerts (1.5).                                                                                                                                                                 |
| **Token expiry**                           | Posts fail after 7 Mar 2027                                                                | Reminder (3.6); get_project check before the first job of the day.                                                                                                            |
| **Grok drift**                             | Wrong project, false "saved", wrong style                                                  | Desk verifies Drive; new Grok project (3.2); Phase 5 removes Grok.                                                                                                            |

---

## 7. Your order of work (start here)

1. **Today/tomorrow:** answer D1–D5 (or accept the defaults). Move the VI Grok radars (3.2). Create `PROGRESS - news pipeline.md` and add it to the News Desk project.
2. **Claude Code in the signal-studio repo, ticket 1 (about 3 days, this week):** 1.1 limiter, 1.2 post confirmation, 1.3 views tracking, 1.5 alerts. The first keep/switch review (14 Dec) needs this data.
3. **Check it works:** after a day of posts, the shortlist rows fill their post links and views on their own.
4. **Claude Code in the trends-engine repo, ticket 2 (about 3 days):** 2.1 brand rows (VI lifestyle → news first), 2.2 hard filters, 2.3 saga flag, 2.4 Drive export, 2.5 start time (quickest fix: re-enable the home-PC task `TrendsEngineDaily` so it runs before the 06:53 IST desk run).
5. **Me:** 2.6 runbook, 3.1 health line, 3.5 archive (after OK), 3.6 reminder, 4.1 review views.
6. **14 Dec:** first Monday review with real numbers (4.2).
7. **Late Dec:** Gate 1 re-check result (2.7) and image engine decision (5.1).
