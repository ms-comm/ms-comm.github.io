# CLAUDE.md

> **Update this file + the relevant `docs/` file at every code change.**

---

## Project — MS Comm'

Dual-stack photography portfolio with integrated photo gallery:
- **Frontend**: Static HTML/CSS/JS on GitHub Pages (`https://ms-comm.github.io/`)
- **Backend**: Node.js/Express on Fly.io (`https://ms-comm-server.fly.dev`)

---

## Critical Rules

| Rule | Detail |
|------|--------|
| **Never commit `photo-server/`** | Backend deploys via `fly deploy` only — no GitHub exposure |
| **User deploys backend** | `fly deploy` is run manually by the user, not automated |
| **Frontend → GitHub** | Push root HTML/CSS/JS/assets to deploy to GitHub Pages |
| **Update docs on change** | After any code change, update CLAUDE.md + the relevant `docs/*.md` |

---

## Commands

### Frontend
```powershell
python -m http.server 8080        # local dev → http://localhost:8080
git add <files>
git commit -m "description"
git push origin main               # PowerShell: no && chaining
```

### Backend
```powershell
cd photo-server
npm install
npm run dev                        # hot-reload → http://localhost:3000/admin
fly deploy                         # production deploy (user runs this)
fly logs                           # check prod logs
fly secrets set KEY="value"        # set env var
```

---

## Docs — Detailed Reference

| File | When to read |
|------|-------------|
| [docs/server.md](docs/server.md) | Routes, services, DB schema, rate limits, deploy checklist |
| [docs/website.md](docs/website.md) | Pages, CSS system, i18n, photo gallery, checkout, client-side ZIP |
| [docs/admin_panel.md](docs/admin_panel.md) | Admin SPA tabs, upload flow, face detection, translation editor |
| [docs/flickr_integration.md](docs/flickr_integration.md) | OAuth, circuit breaker, CDN URLs, watermarking, 429 strategy |
| [docs/fixes_and_issues.md](docs/fixes_and_issues.md) | Applied fixes, known limitations, pending issues, diagnostics |
| [docs/guidelines.md](docs/guidelines.md) | Hard rules, image specs, what to ask before changing, common mistakes |

---

## Architecture at a Glance

```
GitHub Pages (static)          Fly.io (Node/Express)
─────────────────────          ─────────────────────
index.html                     server.js
photos.html ──────────────────▶ /api/public/*
checkout.html                  /api/orders/*
assets/js/i18n.js              /api/admin/*  (session auth)
assets/data/translations.json  /admin  (SPA)
                               backend/db/*.json  (JSON on /data volume)
                               Cloudflare R2 (master / wm / display) — source of truth
                               Flickr — legacy read fallback only
                               /api/account/*  (client accounts, Bearer accountToken)
                               Stripe (checkout), Gelato (Atelier)
```

---

## Key Constraints

- **Photo downloads (ZIP)**: Album and order ZIPs are **streamed server-side** (`POST /api/public/albums/:id/download` after `download-check`, `GET /api/orders/:id/download-all?token=`), sourced from R2. The old browser `fflate` ZIP was removed (2026-12-07). Every download needs an account (`dlTicket`) except valid purchase tokens.
- **Private albums** (`private`, `private-watermark`, `private-nocode`): never opened by `?album=` deep link, never shareable; access = code (`_albumCode`) or named grant (`_albumGranted`, account `dlTicket`). `private-watermark` always downloads `wm=1`.
- **Accounts**: `account.js` stores the Bearer `accountToken`; it is revoked on password change/reset (`change-password` returns the new one). E-mail confirmation link: `compte.html?verify=<token>`.
- **Asset versions**: every local `assets/js|css` reference uses ONE shared `?v=` value — bump it everywhere at once.
- **i18n**: `shouldSkip()` in `i18n.js` must NOT skip `data-i18n` elements — DICT handles all text nodes. `applyDataI18n` is a dead path (no `_i18n` section in translations.json).
- **Watermark**: Applied once at upload (R2 `wm`/`display` levels). Never re-applied on download.
- **Fly.io volume**: `/data` → `ms_comm_data`. Photo metadata in `db/`; bytes live in R2.
- **Tests**: `node tests/<name>.test.js`; server-backed tests find the backend via `$MSCOMM_BACKEND_DIR`, then `../backend`, then legacy `photo-server/` (`tests/_backend-path.js`).

---

## Common Issues

| Symptom | Cause | Fix |
|---------|-------|-----|
| Admin panel blank | Backend not running | `npm run dev` in photo-server/ |
| Flickr uploads fail | Circuit breaker open | Wait 10 min or reset in Settings |
| ZIP download 429 | Legacy Flickr-only rows | Migrate rows to R2; ZIP is server-streamed from R2 |
| Session errors on Windows | OneDrive/Defender lock | Ignore (suppressed), or set `SESSION_DIR` to temp |
| `SESSION_SECRET` error on Fly | Env var missing | `fly secrets set SESSION_SECRET="..."` |
| Translations not updating in EN | `shouldSkip` bug | Check `i18n.js` — `data-i18n` skip must not be present |
| Upload crashes after ~30 photos | Fly.io CPU burst credit exhaustion | watermark q82 + no preview copy — see [docs/fixes_and_issues.md](docs/fixes_and_issues.md) |
