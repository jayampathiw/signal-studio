# P2.6 — signal-studio-worker image. Runs the engine's `ss` CLI (packages/core)
# against a real project's job, with every runtime dependency the current
# templates/providers actually shell out to: ffmpeg (assets/audio-mix),
# Chromium (via @remotion/renderer, packages/render/remotion), python3
# (packages/media's kokoro/piper TTS + whisper subtitles).
#
# Built and tested locally (build + smoke test — see refactor-plan.md P2.6)
# against this Dockerfile before it was ever pushed; not yet run through the
# real image.yml GitHub Actions pipeline (needs a push to trigger it).

# ---- deps: install the full pnpm workspace once, cached separately from
# the runtime layer so an app-code-only change doesn't reinstall every dep ----
FROM node:22-bookworm-slim AS deps

# Pinned to the exact version this repo develops against (pnpm --version
# locally) — a floating `pnpm@10` resolved to a newer 10.x patch here and hit
# ERR_PNPM_LOCKFILE_CONFIG_MISMATCH against this repo's lockfile, even though
# the major version matched.
RUN corepack enable && corepack prepare pnpm@10.22.0 --activate

WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc ./
COPY apps/dashboard/package.json apps/dashboard/package.json
COPY projects/assemblex-factory/packs/package.json projects/assemblex-factory/packs/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/render/core/package.json packages/render/core/package.json
COPY packages/render/ffmpeg/package.json packages/render/ffmpeg/package.json
COPY packages/render/remotion/package.json packages/render/remotion/package.json
COPY packages/media/package.json packages/media/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/types/package.json packages/types/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/providers/package.json packages/providers/package.json
COPY packages/templates/clips-overlay/package.json packages/templates/clips-overlay/package.json
COPY packages/templates/compilation/package.json packages/templates/compilation/package.json
COPY packages/templates/stills-kenburns/package.json packages/templates/stills-kenburns/package.json
COPY packages/templates/shorts-916/package.json packages/templates/shorts-916/package.json
COPY packages/templates/case-file/package.json packages/templates/case-file/package.json
COPY packages/templates/carousel/package.json packages/templates/carousel/package.json
COPY packages/templates/image-reel/package.json packages/templates/image-reel/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/api/package.json apps/api/package.json
# ^ Real bug caught by actually running `ss run-local` inside this image for
# P2's T-L gate: this hardcoded COPY-per-package list (chosen over copying
# every package.json in one shot so an app-code-only change doesn't bust the
# deps layer's cache) is exactly as fragile as it looks — every package
# added after P2.6 first wrote this file (P2.1's/P2.2's templates, P2.5's
# apps/worker, P2.7's apps/api) was silently missing from `pnpm install`
# here, so their `node_modules` — including `@signal-studio/core` itself —
# never existed at all inside the image, even though the runtime stage's
# later `COPY . .` brought over their real source. `ss validate` (P2.6's own
# smoke test) never caught this because it only touches `packages/core`
# directly. **Caught again for real at P4.2's T-L gate (2026-09-25)**: the 4
# templates added by P3.1-P3.3 (stills-kenburns, shorts-916, case-file,
# carousel) were still missing from this list — `ss worker` crashed on
# startup with `ERR_MODULE_NOT_FOUND '@signal-studio/render-ffmpeg'`
# (imported transitively by `shorts-916`'s own `compile.ts`), since
# `ss run-job`'s `TemplateHandler` registry (built after this list was last
# updated) imports every template unconditionally at module load, not
# lazily per job. Whoever adds the next new workspace package needs to add
# its `package.json` here too, or hit this same failure — same warning as
# directly. Whoever adds the next new workspace package needs to add its
# `package.json` here too, or hit this same failure.

# --ignore-scripts: the dashboard's Angular postinstall and any other
# package-side build scripts aren't needed for a worker image; the worker
# never runs `ng build` or similar. Real per-package build steps (none exist
# today — every package here is plain ESM/TS run directly) would need this
# revisited.
RUN pnpm install --frozen-lockfile --ignore-scripts

# ---- runtime ----
FROM node:22-bookworm-slim AS runtime

# ffmpeg: assets stage (packages/core/src/stages/assets.ts) + audio-mix
#   (apps/video/src/longform/audio-mix.js) + golden tooling.
# python3/pip: packages/media's tts.py (kokoro), tts_piper.py (piper),
#   subtitles.js (whisper CLI).
# espeak-ng: kokoro's phonemizer backend.
# Chromium shared libs (not Chromium itself — @remotion/renderer downloads
#   its own pinned "Chrome Headless Shell" binary and needs these system
#   libraries present to run it): per Remotion's own documented Docker
#   requirements (remotion.dev/docs/miscellaneous/docker).
# poppler-utils: `document` asset sources (Track P, ADR-003) — pdftoppm
#   renders a PDF page, pdftotext -bbox-layout finds quoted text on it.
# fontconfig: PNG/video text rendering (FactOverlay etc. self-host their own
#   TTFs under pilot/public/fonts, but fontconfig itself is still needed by
#   Chromium/Cairo to resolve font families at all).
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    espeak-ng \
    fontconfig \
    poppler-utils \
    ca-certificates \
    libnss3 \
    libdbus-1-3 \
    libatk1.0-0 \
    libgbm1 \
    libasound2 \
    libxrandr2 \
    libxkbcommon0 \
    libxfixes3 \
    libxcomposite1 \
    libxdamage1 \
    libatk-bridge2.0-0 \
    libpango-1.0-0 \
    libcairo2 \
    libcups2 \
    && rm -rf /var/lib/apt/lists/*

# Debian bookworm's system pip is externally-managed (PEP 668) — this image
# only ever runs the specific scripts above, not arbitrary host Python, so a
# venv is unnecessary ceremony; --break-system-packages is the documented
# escape hatch for exactly this "it's a container, not a shared host" case.
#
# CPU-only torch, installed *before* the packages that depend on it — pip
# won't reinstall an already-satisfying package, so this pins the dependency
# resolution before openai-whisper/kokoro get a chance to pull the default
# PyPI wheel. That default wheel bundles full CUDA (nvidia-cublas, cudnn,
# nvidia-nvjitlink, etc.) — completely unused by a CPU-only container, and
# alone blew this image from ~2GB to 9GB (measured: the pip layer was
# 6.77GB before this fix). The CPU wheel index is PyTorch's own documented
# way to get a CUDA-free build.
RUN pip3 install --break-system-packages --no-cache-dir \
    torch --extra-index-url https://download.pytorch.org/whl/cpu

# `faster-whisper` was deliberately dropped at P2.6 (nothing imported it
# yet — see that commit's own note) and is **added back here at P3.4**, now
# that `packages/providers/src/captions-faster-whisper.ts` is a real
# consumer (`packages/media/captions_faster_whisper.py`). `openai-whisper`
# stays too — `packages/media/subtitles.js` still shells out to it and
# hasn't been migrated off yet (that migration is P3.7's "delete the old
# world," not this provider's job); both coexist until then.
RUN pip3 install --break-system-packages --no-cache-dir \
    kokoro \
    piper-tts \
    openai-whisper \
    faster-whisper \
    soundfile \
    numpy \
    && find /usr/lib/python3*/ -name '__pycache__' -exec rm -rf {} + 2>/dev/null; \
    find /usr/local/lib/python3*/ -name '__pycache__' -exec rm -rf {} + 2>/dev/null; \
    true

WORKDIR /repo
# pnpm creates a node_modules symlink dir *inside every workspace package*
# (pointing back into the root's .pnpm virtual store), not just one at the
# repo root — copying only /repo/node_modules leaves every package unable to
# resolve its own dependencies. Copy the whole deps stage tree (package.json
# files + every node_modules dir, no app source yet) first, then lay the
# real source on top — .dockerignore excludes node_modules from this second
# COPY so it can't stomp on what deps just produced.
COPY --from=deps /repo ./
COPY . .

FROM runtime AS prewarm

# Bake the kokoro-js ONNX model (~90MB) into the image so a worker never does
# a first-run download in production. HOME=/root here (running as root),
# matching tts-kokoro-js.ts's `os.homedir()`-based cache path. Must run as a
# real file (docker/warm-kokoro-js.mjs), not `node -e` — see that file's own
# header comment for the real bug this avoids.
RUN node --experimental-strip-types docker/warm-kokoro-js.mjs

# Bake Remotion's own headless-Chromium binary into the image too — found
# real and load-bearing at P4.2's local T-L gate: a worker's first real
# render otherwise triggers a ~92MB in-process download that can itself eat
# past `renderMedia`/`renderStill`'s 30s-default render timeout, especially
# under the CPU contention of two concurrent renders on a small (2-vCPU) VPS.
# See docker/warm-remotion-browser.mjs's own header for why it can't just
# `import '@remotion/renderer'` directly.
RUN node --experimental-strip-types docker/warm-remotion-browser.mjs

# Bake the faster-whisper `tiny` model (~75MB) too: case-file captions
# transcribe every job's narration (P.10), and without this the first job
# after each restart downloaded it from Hugging Face, unauthenticated.
# Same /root/.cache as above; the script loads it local-only at run time.
RUN python3 packages/media/captions_faster_whisper.py --warm

FROM prewarm AS final
# P2.5: apps/worker/src/cli.ts is now the full `ss` command set (validate,
# run-local, run-job, upload, worker) — packages/core/src/cli/ss.ts (what
# this pointed at when P2.6 first built this image) only ever implemented
# `validate`, since packages/core deliberately can't depend on
# @signal-studio/db/providers/render/templates. `ss validate` itself is
# unchanged behavior either way.
# `ss` on the PATH too, so commands run in a live container read like the
# docs: `docker exec signal-studio-worker-1 ss test-alert` (an exec skips the
# ENTRYPOINT). The image has no iproute2, so nothing else is called `ss`.
RUN printf '#!/bin/sh\nexec node --experimental-strip-types /repo/apps/worker/src/cli.ts "$@"\n' > /usr/local/bin/ss \
  && chmod +x /usr/local/bin/ss
ENTRYPOINT ["node", "--experimental-strip-types", "apps/worker/src/cli.ts"]
