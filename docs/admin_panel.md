# Admin Panel — photo-server/admin/

> Access: `https://ms-comm-server.fly.dev/admin` (prod) or `http://localhost:3000/admin` (dev)
> Single-page app — no build step. Edit files and reload.

## Files

| File | Purpose |
|------|---------|
| `admin/index.html` | Full SPA HTML + inline styles |
| `admin/js/admin.js` | All logic (~4000+ lines): CRUD, upload queue, face scan, settings, text/service editors |
| `admin/css/admin.css` | Admin-specific styles |

## Tabs / Pages

| Tab | `navigate()` key | What it does |
|-----|-----------------|--------------|
| Dashboard | `dashboard` | Stats overview: photo/album counts, revenue, downloads, visits, histogram, top photos, recent orders |
| Clients | `clients` | Client list derived from orders (email key), segments, and per-client detail sheet; returning from a detail refreshes safely even when requests finish out of order |
| Photos | `photos` | Photo grid/list with search/filter, inline edit, upload queue, Flickr badge |
| Albums | `albums` | Album CRUD, public/private toggle, email code sender, Flickr photoset sync |
| Faces | `faces` | Face detection results grid, person tagging, bulk scan launch |
| Orders | `orders` | Order list, download token generation, order status |
| Texts | `texts` | i18n translation editor + editable services catalog, GitHub push |
| Settings | `settings` | Prices, watermark, SMTP, Flickr API keys, password change |

## Key Functions in admin.js

### Auth
- `checkAuth()` → `showLogin()` / `showAdmin()`
- Session expires → redirect to login screen automatically

### Photos
- `loadPhotos()` — fetches + renders photo grid or list view
- `photoCardHTML(p)` / `photoTableRow(p)` — render modes
- `uploadQueue` — drag-drop multi-file upload with progress
- `adminDownloadPhoto(id, resolution)` — creates `<a>` tag and clicks it → browser downloads via `/api/admin/photos/:id/download?resolution=original`
  - Goes **through the server** which streams from Flickr (`streamFlickrSized`)
- `toggleAdminDl(id)` — shows download resolution menu per photo
- `hasPrivateOriginal(p)` — true when `flickrWatermarkId` set (original is in private Flickr album)
- Sidebar tab `Corbeille` loads `GET /api/admin/photos?downloadType=trash` while reusing the Photos grid/list.
- Delete actions move photos into the 7-day trash, set them private, and hide them from the public site.
- Trash mode offers `Restaurer` or `Supprimer définitivement` for selected photos, plus `Restaurer tout` for the full trash. Permanent deletion requires confirmation.
- Upload duplicate checks ignore trashed photos, so a re-import is allowed while the old photo remains in trash.
- Restore rechecks the destination album type; a photo restored into a now-private album remains `downloadType: private` and cannot be republished accidentally.
- Private album share copies only `https://ms-comm.github.io/photos.html?private=1`; the access code is not embedded in the URL and is given separately.
- **Named access (`#album-access-fields`)**: for a **saved** album of a private type, the album modal lists the people who may open it without the code. Add by e-mail (`#album-access-email` + `#album-access-add`), revoke from `#album-access-list`. `toggleAccessFields()` hides the block for a new or non-private album; `openEditAlbum` clears then reloads through `loadAlbumAccess()`, and `togglePrivateFields` re-evaluates it on every type change. The grant is keyed by normalised e-mail, so granting to someone who has no account yet is valid — the album appears in their « Mon espace → Mes albums partagés » as soon as they sign up with that address. Backing store: `db/album-grants.json` (see [server.md](server.md)).
- Album type `private-watermark` uses the same code/email fields as `private`, but labels the album `Privé · filigrane` and authorizes only watermarked visitor downloads.
- Switching an existing non-private album to any private type first makes every linked original/watermark Flickr copy private, including trash, then forces active photo metadata to `downloadType: private`. If Flickr privacy cannot be verified, the type change is rejected.
- Photos uploaded into a `private`, `private-watermark`, or `private-nocode` album, moved there from the photo editor, or bulk-moved there are forced to `downloadType: private`; the backend enforces this even if the client sends another type.
- `downloadType: private` means hidden on the public site and hidden on Flickr: both `flickrOriginalId` and `flickrWatermarkId` are set private. `private-watermark` and `private-nocode` albums are treated the same as private albums for upload/move enforcement.
- The list select-all checkbox toggles visible rows: first click selects all current rows, second click clears them. Toolbar actions are grouped into `Visages` and `Sync` menus, with the bulk selection bar using consistent outline buttons and sticky positioning while scrolling.
- Bulk album/type changes run sequentially instead of `Promise.all` so Flickr permission updates do not get burst-rate-limited; a Flickr permission failure is shown as an error instead of a false success.
- Long selected-photo actions show `bulk-progress-modal`, block the admin UI, and update `done / total` after every photo.
- Selected photos expose `Réparer aperçus`. It tries to refresh the Flickr URL and recreate the local preview without reupload; if a watermark copy is missing it asks before launching `Filigrane`.
- Selected photos with `flickrOriginalId` but no `flickrWatermarkId` expose the `Filigrane` action. It calls `/api/admin/photos/bulk/create-watermark`, creates the missing watermarked Flickr copy, stores `flickrWatermarkId`/`flickrWatermarkUrl`, then re-applies the correct Flickr visibility.
- The global topbar no longer shows "Importer des photos"; importing remains available from the Upload sidebar tab.
- Settings and topbar only show worker/job sync details when gallery-app is connected; when offline, queued/failed job text is hidden.
- The shared-album picker in a client sheet uses a permanent black surface (`color-scheme: dark`), including native `<option>` rows on light OS themes.

### Upload Flow
1. File selected / dropped → added to `state.uploadQueue`
2. `prepareUploadPage()` calls `loadWatermarkAssets()` — fetches custom font + logo PNG once via `/api/admin/settings/watermark-font` and `/api/admin/settings/watermark-image`
3. For each file: if `OffscreenCanvas + createImageBitmap + FontFace` supported (Safari 16.4+, iOS 18+, modern Android/Chrome), browser generates the watermark image via `generateClientWatermark()` — zero server CPU cost
   - Decodes + resizes to FLICKR_WM_MAX (3840) in one `createImageBitmap` call with `resizeWidth/resizeHeight` (memory-efficient on mobile)
   - Applies gradient + logo + text on OffscreenCanvas, exports as JPEG q82
   - If unsupported or assets not loaded → falls back to server-side sharp
4. `POST /api/admin/photos/upload` sends both `photo` (original) + `watermark` (browser-generated, optional) as multipart fields
5. Server: if `watermark` field present → skips `generateWatermarkedFlickrFile`, uploads browser file to Flickr directly; if absent → server-side sharp (existing path)
6. Pipeline upload (`MAX_IN_FLIGHT=4`): `uploadFile()` returns `{sent, done}` — `sent` resolves on `xhr.upload.onload` (file received by server), `done` resolves when server responds. `tryStartNext()` is called on `sent` so the next file starts uploading while server is doing Flickr upload (~15s). At most 4 concurrent XHRs. ETA = `avgMs × remaining / active`.
7. Progress modal: shows per-file rows (always visible), connection speed (KB/s or MB/s), ETA, cancel button shows "Annulation…" when clicked
8. Duplicate detection: checks last-3-days uploads by filename
9. Upload tab stores a batch history in `upload-history.json`: start/end time, album, visibility, total/imported/failed counts, and per-photo result details.

### Face Detection
- `loadFaces()` — load faces + persons from API
- Bulk scan: POST scan job → worker polls `/api/admin/worker/` → 100-parallel face detections
- `openPersonModal(personId)` — tag detected face to named person

### Translation Editor (Texts tab)
- Loads `GET /api/admin/translations`
- Mode switch: **Textes** edits normal i18n entries; **Services** edits `translations.json._servicesCatalog`
- Textes mode: FR column editable through `_fr_overrides`; EN column editable in section data / `_i18n`
- Services mode: category/card/item CRUD for names, prices, old prices, notes, CTA, order, visibility, featured state, layout, and section backgrounds
- Services mode UX: left hierarchy (`Section > Card > Élément`) jumps to the selected editor block; center pane edits fields; right pane shows a live site-style preview
- Add actions scroll/focus the newly created section, card, or item so the admin sees where it was created
- `admin/js/services-admin-ui.js` contains the hierarchy/draft helpers and must stay inside `photo-server/` because Fly deploy copies only the backend folder
- Save button: current implementation uses `POST /api/admin/translations` with `pushGitHub: true`; it writes `translations.json`, then pushes GitHub when a token is configured
- Public `services.html` reads `_servicesCatalog` through `/api/public/translations` and falls back to static HTML if unavailable

### Settings
- Flickr fields auto-save with debounce (300ms) on blur
- Watermark preview updates live
- `flickrDashReset()` / `flickrDashTest()` — circuit breaker management

## Dashboard Stats Structure (from /api/admin/photos/stats)

```json
{
  "totalPhotos": 42,
  "totalAlbums": 8,
  "storageBytes": 1234567,
  "recentPhotos": [...],
  "downloads": { "last24h": 3, "last7d": 12 },
  "visits": { "last24h": 45, "last7d": 200 },
  "revenue": { "total": 150.00, "last7d": 30.00 },
  "histogram": [{ "day": "2026-05-18", "downloads": 2, "visits": 10 }],
  "topPhotos": [{ "photoId": "...", "title": "...", "count": 5 }],
  "flickr": { "configured": true, "open": false, "secondsUntilOpen": 0 }
}
```

## State Object

```js
state = {
  photos: [],          // all photos from API
  albums: [],          // all albums
  settings: {},        // current settings
  view: 'list'|'grid', // photo view mode
  selectedIds: Set,    // multi-select for bulk ops
  uploadQueue: [],     // pending uploads
  currentPage: 'dashboard',
  sort: 'date-desc',
  uploadCompleted: Map,  // dedup: "name|size" → true
  queueDuplicates: Set,  // server-side dup filenames
  throttleHistory: []    // CPU throttle timestamps (adaptive backoff)
}
```

## Adding a New Admin Tab

1. Add nav button in `admin/index.html` with `onclick="navigate('key')"`
2. Add `<section id="page-key" class="page hidden">` content
3. Add `else if (page === 'key') loadKey();` in `navigate()`
4. Add `async function loadKey() { ... }` in `admin.js`
5. Add tab title: `const titles = { ..., key: 'Tab Title' }`
+
## Vue d'ensemble (Overview) — refonte

- Onglet `Dashboard` -> `window.loadOverview(range)` dans `admin/js/dashboard.js`. `loadDashboard()` (ancien rendu)
  reste en repli si `/api/admin/overview` echoue ; l'ancien balisage est conserve masque dans `#dash-legacy`.
- Une seule requete alimente la page : `GET /api/admin/overview?range=7d|30d|90d|12m` (contrat : docs/server.md).
- Structure : en-tete + selecteur de periode / bandeau `A traiter` (masque si `attention[]` est vide, chaque item
  renvoie vers la page concernee) / 4 KPI avec delta vs periode precedente et sparkline / graphes principaux et top
  listes / bloc repliable `Catalogue & systeme`.
- `admin/js/charts.js` expose `window.lineChart`, `window.barChart`, `window.sparkline` : SVG pur, sans dependance,
  avec axes, grille, tooltip, `aria-label` et respect de `prefers-reduced-motion`. Chart.js n'est pas utilise.
- Ordre de chargement obligatoire dans `index.html` : `charts.js` puis `dashboard.js` puis `admin.js`.

## Clients

- Onglet `Clients` -> `window.loadClients(params)` et `window.openClientDetail(id)`.
- Un client porte `type: account` s'il a un compte (`db/accounts.json`), sinon `type: guest` : il est alors derive de
  `orders.json` et identifie par son email normalise, donc son `id` vaut `guest:email@example.com`. Deux commandes
  passees avec la meme adresse en casses differentes forment un seul client, et une inscription ulterieure avec le
  meme email fait basculer la fiche de `guest` a `account` en conservant l'historique.
- Liste : synthese, recherche, segments (Tous / Acheteurs / Prospects / Recurrents / Inactifs), tri, pagination.
  Sous 600 px le tableau devient des cartes.
- Fiche client (refonte phase 3) : lecture en quatre niveaux au lieu d'une pile de blocs de meme poids.
  1. En-tete identite : nom, badges `type` / `Bloque` / opt-in e-mails, contact, anciennete, derniere activite.
  2. Bandeau principal : `Total depense` et `Commandes` dominants a gauche, graphe d'activite 30 jours a droite
     (`barChart` bleu — c'est du comportement, l'or reste reserve a la donnee principale).
  3. Six compteurs secondaires : favoris, telechargements, creations, albums vus, photos vues, connexions.
  4. Deux colonnes : transactionnel a gauche (commandes, favoris, telechargements), comportemental a droite
     (journal d'activite, albums marquants, creations).
- Trois etats sont traites distinctement, ce ne sont pas des cas degrades :
  - `guest` : pas de compteurs a zero ni de graphe vide, mais un encart « Achat sans compte » qui explique pourquoi
    la navigation est inconnue et ce qui se passera si la personne s'inscrit.
  - prospect (compte sans commande) : structure complete, etats vides qui concluent au lieu d'afficher « Aucun ».
  - photo supprimee dans une commande (`exists: false`) : vignette grisee plutot qu'un trou.
- `album_view` est journalise depuis `photos.html` (`openAlbum` et l'ouverture d'un album prive apres code), sinon le
  compteur « Albums vus » resterait a zero.
- Correction transverse : la regle globale `svg { stroke: currentColor }` (prevue pour les icones) cerclait chaque
  barre et chaque zone de survol des graphes d'un trait blanc. `charts.js` marque desormais ses SVG avec la classe
  `.ms-chart`, neutralisee dans `admin.css`. Cela corrige la vue d'ensemble autant que la fiche client.
- Verification : rendu prouve en navigateur reel (Chrome headless, login admin reel sur un `DATA_DIR` isole) aux
  largeurs 1440 / 900 / 390 pour les trois etats, sans erreur JS.
