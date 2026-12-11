# Fixes & Issues Tracker

> Living document — updated after every significant fix or known issue.
> Backend changes require `fly deploy` by user to take effect.

---

## Applied Fixes

### [FIXED, DEPLOYED 2026-12-11] 2026-12-10 — CRITICAL: server filesystem publicly downloadable
- `server.js` served `path.join(__dirname, '..')` statically "for local dev", in production too. In the image the app is `/app`, so `..` is `/`: `/data/db/settings.json`, `accounts.json`, `orders.json` answered 200 to anyone. Present since at least 2026-09-05.
- Now dev only, and limited to the sibling `frontend/` folder. Production serves no site files (GitHub Pages does).
- Every secret stored in `settings.json` must be considered leaked and rotated (admin password, SMTP, GitHub, Flickr, Gelato, worker token, Stripe values saved there), as well as order download tokens and album codes.
- Rule: never mount `express.static` on a parent directory.
- Verified after deploy: `/data/db/*.json`, `/app/server.js`, `/etc/hostname` → 404; `/healthz`, `/admin/`, public API → 200.
- Same review: `npm audit fix` (express/proxy-addr/qs, multer, nodemailer, sharp) clears the critical + high advisories; 4 moderate left (`glob` via `archiver`, needs a major bump). Tests 4/4. Git history matches for `sk_live_`/`whsec_` are placeholders, not secrets.

### [FIXED] 2026-12-10 — Admin Emails page + e-mail logo
- Template list: titles were black on black and centred (`<button>` defaults); now `color:var(--text)`, left-aligned.
- Preview uses the real mail shell (`GET /api/admin/emails/layout` → `emailManager.BASE`) instead of bare HTML. CSP `imgSrc` allows `https://ms-comm.github.io` for the logo.
- Filter gains Album partagé, Bienvenue, Personnalisé; sidebar badge shows 0 instead of an empty pill.
- All e-mails used `logo_white-removebg.png` (black letters, for white backgrounds) on a dark shell. Now `logo_black-removebg.png`: file names give the BACKGROUND colour.

### [FIXED] 2026-12-10 — Broken thumbnails in admin client sheet (R2 photos)
- `services/insights.js` built thumbs from Flickr/local preview only; R2 photos have neither, so downloads, favorites, orders and creations showed broken images. Now uses the shared `stats.thumbOf` (R2 → Flickr → local).
- Same fallback bug fixed in `routes/adminFaces.js` and public `/persons` routes (`photoToPublic().previewUrl`).
- Rule: never build a photo URL from `flickrWatermarkUrl || /storage/previews` directly.

### [FIXED] 2026-12-08 — Album cover zoom
- Admin cover framing editor: new Zoom row (−/+ buttons, slider 100–400%), mouse wheel / pinch = zoom, Shift+wheel = pan, keys `+`/`-`. Drag pan scaled by zoom.
- `coverPosition` now `{x, y, zoom}` (`normalizeCoverPosition` clamps zoom 1–4, default 1). Old albums without zoom = 1.
- Rendered as `transform:scale(var(--cover-zoom))` + `transform-origin` = focal point: admin cards/thumbs/detail (`adminCoverStyle`) and public `photos.html` (`coverStyleCss`).
- Admin asset versions bumped (`?v=20261208-coverzoom`). Tested locally: save persists zoom.

### [FIXED] 2026-12-07 — Backend audit (security, data paths, stability)
- **Purchase token**: `downloadGate` only accepts `?token=` if it belongs to an order for that photo (`db.validateDownloadToken`). Before, any `?token=x` skipped the account requirement on every download route (album ZIP included).
- **Orders**: `GET /api/orders/:id` requires `?token=<orderDownloadToken>` or the owning account; orders take the account from session OR `Bearer` token.
- **Email verification**: new accounts start `emailVerified:false`; past orders and album grants addressed to that email attach only after `POST /api/account/verify-email` (link in the welcome email, `compte.html?verify=`), or after a password reset. `POST /api/account/resend-verification`. Legacy accounts (no flag) count as verified.
- **Token revocation**: account bearer tokens carry `tokenVersion`; password change/reset bumps it. `change-password` returns a fresh `accountToken`.
- **Album codes**: CSPRNG, 8 chars, no ambiguous characters (was `Math.random`, 6 chars). Code verification rate-limited (30 / 15 min / IP).
- **Worker token** (`syncApiToken`): may not call faces `reset/*`, `sync-token/*`, `scan-jobs/purge`, `DELETE persons/:id`, `photos/bulk-rename` (admin session only).
- **Payment debug mode**: in production only honoured for an admin session (or `PAYMENT_DEBUG_PUBLIC=1`).
- **Promo codes**: were read/written at `<app>/db/promo-codes.json`, a folder absent from the production image → creating a code failed, validation always missed. Now `DATA_DIR/db` via `db.getPromoCodes/savePromoCodes`.
- **Storage paths**: `imageProcessor` + `adminPhotos` use `DATA_DIR/storage` (was `<app>/storage`, not on the volume; workerApi already read previews from `DATA_DIR`).
- **Album delete**: single `photos.json` rewrite + background cleanup of local files, **R2 levels** (were orphaned) and Flickr.
- **ZIP jobs**: same album policy as public routes (paid → 403, `downloadAllEnabled:false` → 403) for non-admins.
- **Tracking/analytics IPs**: stored as salted HMAC token (`ip_…`, `runtimeSecrets.hashIp`; salt = `ANALYTICS_IP_SALT` or derived from `SESSION_SECRET`). `req.ip` used (trust proxy) instead of the spoofable first `X-Forwarded-For`. Existing raw IPs in prod files are not rewritten.
- **Granted albums** (`/api/account/albums*`): hide half-uploaded R2 rows like the public gallery.
- **Docker**: Node 22 (AWS SDK drops Node 20 in Jan 2027), `--expose-gc --max-old-space-size=384`; `.dockerignore` excludes `db/ storage/ sessions/ test/ docs/`.
- `send-email` default `siteUrl` = `SITE_URL/photos.html` (was `localhost:8080`).
- Prod observation 2026-12-07: 3-min health-check failure at 22:18 UTC without restart → event loop blocked. Likely cause: `track-events.json` (25 MB) rewritten per tracking batch; the pending NDJSON journal change in `services/tracking.js` removes this rewrite once deployed.

### [FIXED] 2026-12-07 — Frontend audit (private albums, downloads, account, checkout)
**Issues → fixes**:
- `?album=<id>` could open a private album card without code; private albums showed share buttons → `isPrivateAlbumType()` (`private`, `private-watermark`, `private-nocode`) routes to the code modal; share hidden on cards, album bar and lightbox.
- `downloadPhotoWatermarked` lost `wm=1` after the copyright modal (and on the sign-in replay) → watermark always forced.
- Granted albums (Mon espace) fell back to the public download path → `_albumGranted` uses the private path with the account ticket.
- Album purchases without a token got a fake `album:<id>` token (rejected by the server) → removed.
- `compte.html` stayed on the signed-out view after login → full repaint on session change; e-mail confirmation (`?verify=`, banner + resend); new `accountToken` kept after password change.
- Checkout did not send the account → `Authorization: Bearer` on `create-payment-intent`, `/api/orders`, `/confirm`; Stripe mounts when the e-mail is prefilled.
- Dead `fflate` ZIP code, duplicate `updateAlbumSelectionUI`, and an obsolete test removed; asset `?v=` unified (`20261207a`); Atelier counter showed the variant label instead of `n / total`.
- Tests resolve the backend via `tests/_backend-path.js` (was hard-coded `../photo-server`).
**Deployed**: GitHub Pages on push; backend contract changes need `fly deploy`.

### [FIXED] 2026-12-07 — Album imports duplicated (220 imported → ~600 shown)
**Symptoms**: An album showed far more photos than were imported.
**Root causes**:
1. Admin `GET /api/admin/albums` counted trashed photos (trash keeps `albumId` for restore), so deleting then re-importing inflated the count.
2. The R2 direct upload never checked the album for the same file: re-dropping a folder, a second tab or a restored IndexedDB queue each produced new UUIDs. `check-duplicates` only warned on names from the last 3 days, across all albums.
**Fix**:
- Album count/cover ignore `deletedAt` photos.
- `prepare-levels` returns `{duplicate:true}` when the album already holds the same name + byte size (no browser processing, no R2 traffic). `finalize-levels` re-checks atomically inside `db.mutate` (name + size, or name + dimensions for legacy rows), removes the orphan R2 objects and returns the existing photo. New rows store `sourceSize`.
- Upload UI shows `↷ Déjà dans l'album (ignorée)` and counts skipped duplicates.
- `check-duplicates` is per target album, name + size, no 3-day limit; re-runs on album change.
- `POST /api/admin/photos/dedupe {albumId, apply}` + album detail button “Nettoyer les doublons”: keeps the oldest finalized copy, moves the others to trash (restorable 7 days).
- `DELETE /api/admin/photos/trash` + “Vider la corbeille” button; “Tout sélectionner” in the bulk bar; per-photo trash actions are Restore / Delete permanently.
- Per-photo action buttons unified (`photoActionsHTML`, same `.action-btn` in grid and list).
**Deployed**: requires `fly deploy`.

### [FIXED] Async album ZIP — CloudFront 502 loop with Axios User-Agent
**Symptom**: A 302-photo job repeatedly failed on the same photo with `502`, reset its attempt counter, and restarted forever when the browser polled status.

**Root cause**: Live probes from the same Fly machine and exact Flickr URL returned `502 Error from cloudfront` with Axios' default User-Agent, but `200/206 image/jpeg` with a browser User-Agent. The previous “original + getSizes Original” fallback could also resolve to the same `_o` URL, and the worker reset attempts after exhaustion.

**Fix**: Use the tested browser User-Agent and three exact Flickr sources with cache-busting: `_o` from owner metadata, Flickr-provided `_k` validated by exact label/suffix, then validated `_b` from `getInfo`. Wait 5/10 seconds, then mark the job `failed` after the third aggregate failure. Polling cannot restart failed jobs; an explicit new click within 10 minutes reuses completed checkpoint files. Reuse keys include album policy and exact Flickr source IDs. Streams use `pipeline()`, active archives heartbeat, archive warnings fail closed, async route errors reach Express middleware, and the gallery stops on failed, missing, or malformed job responses while restoring the button.

**Verification**: `tests/flickr-zip-downloader.test.js`, `tests/album-zip-worker.test.js`, `tests/album-zip-jobs.test.js`, `tests/zip-archive.test.js`, `tests/async-route.test.js`, JavaScript syntax checks, and a live Fly-to-Flickr probe with the production headers.

### [IMPLEMENTED] Asynchronous resumable album ZIP jobs
Large album exports now prepare in the background, checkpoint each Flickr photo, stop after three failed sources, and expose a ready ZIP only after every requested photo is staged. Jobs use `storage/tmp/zip-jobs`, ready artifacts expire after one hour, and reserve 1 GB headroom on the 5 GB volume. The gallery shows progress and the exact terminal error when Flickr remains unavailable.

The worker now logs `photo N / total` and waits 3 seconds between successful Flickr photos. The legacy stream route has the same spacing and progress logs while older cached frontend pages transition to the job flow.

### [FIXED] Album ZIP — 429 impossible to avoid server-side, moved fully client-side
**Symptom**: The 302-photo private album `Mariage Sophie&Antoine` could never be prepared; the job died around photo 272 with HTTP 429.
**Investigation**: A Freebox relay (VM `hermes`, residential IP 91.166.153.228) was built and tested to bypass the limit. Result: the relay also received 429 (20/20 failures on the blocked range), while the browser on the same home connection downloaded the exact same URLs 10/10 in 0.4 s. The Fly IP and the relay are both rate-limited as *servers*; the visitor browser is not.
**Fix**: Album ZIP no longer uses a server job at all. `downloadAlbumZip()` fetches the Flickr CDN directly from the browser on every device (desktop and mobile) and zips with `fflate`. The relay and its Cloudflare tunnel were disabled, and `FLICKR_RELAY_URL` / `FLICKR_RELAY_SECRET` were unset.
**Verification**: `tests/album-zip-browser-progress.test.js` (banner/modal sync, close-does-not-cancel) plus the full `tests/` suite; live measurement of browser vs relay vs Fly on the wedding album.

### [FIXED] Album ZIP — job killed at ~photo 272/302 by Flickr 429 (server-side worker)
**Symptom**: Private album `Mariage Sophie&Antoine` (302 photos, code `JKIFGE`) always failed around photo 272; the ZIP was never produced.
**Root cause**: `albumZipWorker.js` treated HTTP 429 like any download failure. Each 429 consumed one of the 3 attempts and switched Flickr source — useless, since a 429 rate-limits the Fly IP, not the URL. Three consecutive 429s (5s + 10s waits only) marked the job `failed` permanently. `albumZipJobs.pauseForRateLimit()` existed and `photos.html` already rendered `status: paused` with `resumeAt`, but the worker never called it.
**Fix**: 429 is now handled separately — no attempt consumed, no source switch. The job pauses (`status: paused`), honours `Retry-After` when present, otherwise backs off 60s/120s/300s, doubles the inter-photo cadence (max 8s), then retries the same photo. Job fails only after 6 pauses. Inter-photo delay lowered from 3s to 1s as the nominal cadence, since the adaptive backoff now absorbs rate limits.
**Files**: `photo-server/services/albumZipWorker.js`, `photo-server/services/albumZipJobs.js` (`rateLimitPauses` counter).
**Verification**: `tests/album-zip-worker.test.js` — 429 must not consume an attempt, must pause/resume to `ready`, and must honour `Retry-After`; full `tests/` suite passing.

### [FIXED] Album ZIP — archive aborted after Flickr 429
**Root cause**: Production logs showed a 302-photo private album with 213 entries, then Flickr CDN HTTP 429 responses. The response close handler called `archive.abort()` during normal finalization, producing `ArchiverError: archive was aborted` and an unhandled rejection. ZIP retries also waited up to 75 seconds on an already-blocked Fly IP.
**Fix**: Abort only on the explicit request `aborted` event and never during archive finalization; limit a CDN 429 to one controlled retry, then continue the export with an explicit failed-photo count in logs.
**Files changed**: `photo-server/routes/publicApi.js`, `photo-server/services/zipDownloadPolicy.js`
**Verification**: `tests/zip-download-policy.test.js`; production replay should confirm no `archive was aborted`/`unhandledRejection` after a 429.

### [FIXED] ZIP download — 429 Flickr rate limit on server
**Symptom**: "Tout télécharger (ZIP)" failed silently or with 429 errors.  
**Root cause**: Server-side ZIP assembled photos by fetching each from Flickr CDN → server IP got CloudFront-banned after a few requests.  
**Fix**: Client-side ZIP via fflate (browser). The `GET /api/orders/:id/download-urls` endpoint returns per-photo `{ photoId, filename, token }` with no Flickr API calls. Browser then fetches each photo via `GET /api/public/photos/:id/download?token=xxx` (same-origin, proven to work for individual downloads) and assembles the ZIP in memory.  
**Files changed**: `photo-server/routes/orders.js`, `photos.html`, `checkout.html`  
**Deployed**: requires `fly deploy`

---

### [FIXED] i18n — EN mode translations missing on data-i18n elements
**Symptom**: Switching to English left some UI strings in French.  
**Root cause**: `shouldSkip()` in `i18n.js` returned `true` for elements with a `data-i18n` attribute, deferring to `applyDataI18n` which requires a `_i18n` section in `translations.json` (doesn't exist).  
**Fix**: Removed the `data-i18n` check from `shouldSkip()`. DICT engine now translates all text nodes including those inside `data-i18n` elements.  
**Files changed**: `assets/js/i18n.js`  
**Deployed**: yes (frontend, GitHub Pages)

---

### [FIXED] Admin dashboard — Flickr API limits widget crash
**Symptom**: Dashboard threw JS error when Flickr circuit breaker data was unavailable.  
**Fix**: Removed the entire "Flickr API" dashboard category widget.  
**Files changed**: `photo-server/admin/index.html`, `photo-server/admin/js/admin.js`  
**Deployed**: requires `fly deploy`

---

### [FIXED] Upload CPU saturation — crash after ~30–50 photos
**Symptom**: Fly.io VM CPU climbs above its quota and crashes after 30–50 photo uploads. Increasing the client-side inter-upload pause (even to 5000ms) had no effect.  
**Root cause**: For large sources (up to 8000×12000px, 20 MB), the watermark generation at 4K (3840px) requires libjpeg /2 decode — peak RGBA ~96 MB per photo. Repeated in a large batch, this exhausts CPU burst credits on the 1 shared vCPU Fly.io VM. The pause between uploads doesn't help because the spike happens DURING processing, not between files.  
**Fix** (no change to output resolution — watermark stays 4K):
- Watermark JPEG quality: `90 → 82` — faster encode (~15-20%), smaller Flickr upload (~25%)
- Removed `.withMetadata()` from watermark copy — strips GPS/EXIF (privacy + minor speed)
- Preview generation: **supprimée entièrement du path Flickr**. Les previews locales (`storage/previews/`) n'étaient qu'un fallback pour `flickrWatermarkUrl` qui est toujours rempli quand Flickr est configuré. Suppression = une sharp op et une écriture disque de moins par upload, plus aucun stockage gaspillé.

**Files changed**: `photo-server/services/imageProcessor.js`, `photo-server/routes/adminPhotos.js`  
**Deployed**: requires `fly deploy`

**Additional mitigations applied**:
- `sharp.simd(false)` — disables AVX/NEON vectorisation; ~40-50% less CPU per second, ~2× longer wall time. Keeps usage under sustained quota (~5-6%) so burst credits stop depleting.
- Proactive cooldown before watermark: reads `usage_usec` in existing cgroup monitor (zero overhead), waits up to 6s if CPU > 5% before starting sharp.

---

- Welcome e-mail template = e-mail confirmation message (subject « — confirmez votre adresse e-mail », CTA « Confirmer mon adresse e-mail », 7-day notice). `emailManager.ensureDefaults` migrates the stock system template once; admin-edited bodies are left untouched.
- Duplicate detection tightened: a copy = same filename + exact byte size (`sourceSize`, else R2 `r2Bytes`, + `takenAt`). Name + dimensions alone wrongly matched distinct player-named photos ("Louis HUA.jpg" ×18, same camera size); dimension fallback removed from dedupe, upload skip and queue pre-check. Prod: album « Pro A Messieurs 30/09/26 » 484 → 474 (10 true copies to trash).
- Dedupe also flags interrupted-upload rows (R2 status not `ready`) when a finished row with the same name + dimensions exists in the album. Permanent purge now removes face `appearances` of purged photos and recomputes person counts (10 dead appearances found in prod 2026-12-08).

## Known Limitations

### Stripe `r.stripe.com/b` CORS error in browser console
**Status**: Harmless, not fixable on our side.  
**Detail**: Duplicate `Access-Control-Allow-Origin` header on Stripe's internal telemetry endpoint. Affects all Stripe integrations. Has no impact on payments.

### admin `dev` mode — no `--expose-gc`
**Status**: Minor.  
**Detail**: `npm run dev` uses `nodemon server.js` (no `--expose-gc`), so `global.gc()` calls in the upload handler are no-ops during local dev. In production (`npm start`) `--expose-gc` is present. Not a problem for local testing of small batches.

### Windows dev — session file locks
**Status**: Suppressed, not a crash risk.  
**Detail**: OneDrive/Defender hold file locks on the session store. The session store has 25-retry + fallback-overwrite logic. Set `SESSION_DIR` to OS temp to avoid this entirely.

---

---

### [IMPLEMENTED] Browser-side watermark generation
**Goal**: Eliminate server CPU usage for watermark processing (main bottleneck for large batches).  
**Implementation**:
- Admin JS: `generateClientWatermark(file, settings)` — OffscreenCanvas approach.
  - `createImageBitmap(file, {resizeWidth, resizeHeight, resizeQuality:'high', imageOrientation:'from-image'})` decodes + resizes in one pass (memory-efficient, no full 8000×12000 decode)
  - Replicates server watermark: gradient, logo (PNG from `/api/admin/settings/watermark-image`), text (custom font from `/api/admin/settings/watermark-font`), opacity, rotation, position
  - Exports as JPEG q82 blob (matches server quality)
  - Graceful fallback to server-side when `OffscreenCanvas.convertToBlob` not available (older browsers)
- `POST /api/admin/photos/upload` now accepts `multer.fields([photo, watermark])` — server skips `generateWatermarkedFlickrFile` when `watermark` field is present
- Progress modal: detail rows always visible (no toggle), connection speed displayed (KB/s or MB/s)
- Custom font loaded via FontFace API + `document.fonts.add()` — works in OffscreenCanvas on main thread
**Files changed**: `photo-server/routes/adminPhotos.js`, `photo-server/admin/index.html`, `photo-server/admin/js/admin.js`  
**Deployed**: requires `fly deploy`  
**Compatibility**: Safari 16.4+ / iOS 18+ (iPhone 17) ✓, Chrome 69+ ✓, Firefox 46+ ✓. Older browsers → server fallback.

---

### [IMPLEMENTED] Pipeline upload + cancel button feedback
**Goal**: Eliminate idle client time during server's Flickr upload (~15s per photo).
**Implementation**:
- `uploadFile()` now returns `{sent, done}` — `sent` resolves on `xhr.upload.onload` (client finished sending), `done` on server response
- `tryStartNext()` called from `sent.then()` → next file starts uploading while server handles current one with Flickr
- `MAX_IN_FLIGHT=4` event-driven pipeline replaces 2-worker pool; at most 4 concurrent XHRs
- Cancel button immediately shows "Annulation…" and is disabled on click; reset to "Annuler"/enabled at next upload start
**Files changed**: `photo-server/admin/js/admin.js`  
**Deployed**: requires `fly deploy`

---

---

### [FIXED] i18n backend fetch — no timeout caused cold-start stall
**Symptom**: Admin translation edits not visible on site, or visible only after 10–15s delay.  
**Root cause**: `_fetchTranslations()` had no timeout. If Fly.io backend was sleeping, the page waited 10–15s for the cold start before applying admin edits. Also `applyFrOverrides` was incorrectly called in EN mode.  
**Fix**:
- Added 4 s `AbortController` timeout to backend fetch — falls back to static file immediately if backend is cold
- `applyFrOverrides` now only applied when `currentLang === 'fr'`
- Silent `catch(e){}` in `_loadTranslationsJson` replaced with `console.error` so errors are visible in DevTools  
**Files changed**: `assets/js/i18n.js`  
**Deployed**: yes (frontend, GitHub Pages)

**Important**: To guarantee changes are always visible even when backend is cold, use **"Sauvegarder & Pousser sur GitHub"** in the Texts tab — not just "Enregistrer local". The GitHub push updates the static fallback file that is served when the backend is asleep.

---

### [IMPLEMENTED] Admin panel — watermark download
**Goal**: Allow downloading the watermarked copy of a photo from the admin photo list.  
**Implementation**: Download icon menu now shows "Avec filigrane" (in addition to "Original") for photos that have a `flickrWatermarkId`. Backend streams the Flickr watermark copy via `streamFlickrSized` with `resolution=watermark`.  
**Files changed**: `photo-server/admin/js/admin.js`, `photo-server/routes/adminPhotos.js`  
**Deployed**: requires `fly deploy`

---

## Pending / To-Do

- [ ] Test ZIP flow end-to-end after `fly deploy` (client-side approach was not confirmed working before session closed)
- [ ] Monitor upload stability with large batches (200–300 photos) after browser watermark is deployed
- [x] Reduce Fly.io from 2 CPUs to 1 CPU after browser watermark is confirmed working (scaled to `shared-cpu-1x:512MB` on 2026-07-03)

---

## Diagnostics

### Check server health
```
fly logs                              # live logs
curl https://ms-comm-server.fly.dev/healthz
GET /api/admin/photos/memory          # RSS / heap snapshot
POST /api/admin/photos/memory/gc      # manual GC trigger
```

### Upload crash pattern
If `fly logs` shows `nr_throttled` increasing rapidly or OOM kills → reduce `FLICKR_WM_MAX` further or add more client-side pause via `uploadPauseBetween` setting in admin Settings.
