/* ============================================================================
 *  MS Comm' — Simple FR/EN i18n layer
 *
 *  Works across ALL pages without touching the HTML markup:
 *   - Detects the user language (saved preference > navigator.language).
 *     Default is French. Any other browser language falls back to English.
 *   - Injects a small flag switcher in the top-right of the topbar.
 *   - Walks every text node in <body> and translates matches against a
 *     French → English dictionary. Preserves leading/trailing whitespace.
 *   - Translates the most common attributes (placeholder, aria-label, alt,
 *     title) + the <title> tag + meta description + <html lang>.
 *   - Uses a MutationObserver so dynamically-rendered content (cart,
 *     photo grid, lightbox, etc.) gets translated as it appears.
 *   - Stores original French in a WeakMap so switching back is lossless.
 * ========================================================================= */
(function () {
  'use strict';

  const STORAGE_KEY = 'mscomm_lang';

  /* -----------------------------------------------------------------------
   *  Charger les traductions depuis translations.json (éditable via admin).
   *  Si le fetch échoue (hors ligne, fichier absent), on tombe sur le DICT
   *  inline défini ci-dessous.
   * --------------------------------------------------------------------- */
  let _jsonLoaded = false;
  let _i18nData = {}; /* key → { fr, en } — populated from translations.json _i18n section */

  /* Detect the backend API base — same logic as photos.html / main.js so
     the i18n layer behaves identically across pages. We fetch translations
     from the backend FIRST so admin-panel edits propagate to the live site
     without a GitHub commit. Falls back to the static file on failure. */
  function _i18nApiBase() {
    const h = window.location.hostname;
    if (window.location.protocol === 'file:' || h === 'localhost' || h === '127.0.0.1' || h === '') {
      return 'http://localhost:3000';
    }
    return 'https://ms-comm-server.fly.dev';
  }

  async function _fetchTranslations() {
    const stamp = '?_=' + Date.now();
    /* Try backend first (reflects admin edits immediately).
       4 s timeout: if Fly.io is cold-starting, fall back to static quickly
       rather than blocking for 10–15 s. */
    try {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
      try {
        const url = _i18nApiBase() + '/api/public/translations' + stamp;
        const r = await fetch(url, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
        clearTimeout(timer);
        if (r.ok) {
          const data = await r.json();
          /* The API can lag behind the static bundle after a GitHub Pages
             release. Merge the bundle's newer sections/keys without
             overriding admin-edited API values, so every page remains
             bilingual during that propagation window. */
          try {
            const sr = await fetch('/assets/data/translations.json' + stamp, { cache: 'no-store' });
            if (sr.ok) {
              const staticData = await sr.json();
              Object.entries(staticData).forEach(([section, entries]) => {
                if (!data[section]) { data[section] = entries; return; }
                if (entries && typeof entries === 'object' && data[section] && typeof data[section] === 'object'
                    && !Array.isArray(entries) && !Array.isArray(data[section])) {
                  data[section] = { ...entries, ...data[section] };
                }
              });
            }
          } catch (_) { /* API data remains a valid source on its own. */ }
          console.info('[i18n] loaded from backend (' + Object.keys(data).length + ' sections)');
          return data;
        }
        console.warn('[i18n] backend fetch returned', r.status, '— falling back to static');
      } catch (e) {
        clearTimeout(timer);
        if (e.name === 'AbortError') {
          console.warn('[i18n] backend timeout (4 s) — falling back to static');
        } else {
          console.warn('[i18n] backend unreachable (' + e.message + ') — falling back to static');
        }
      }
    } catch (_) { /* AbortController unsupported — already logged above */ }
    /* Static fallback (always present on GitHub Pages). */
    try {
      const r = await fetch('/assets/data/translations.json' + stamp, { cache: 'no-store' });
      if (r.ok) {
        const data = await r.json();
        console.info('[i18n] loaded from static (' + Object.keys(data).length + ' sections)');
        return data;
      }
      console.warn('[i18n] static fetch returned', r.status);
    } catch (e) {
      console.warn('[i18n] static fetch failed:', e.message);
    }
    console.warn('[i18n] using only the inline DICT (no JSON source loaded)');
    return null;
  }

  async function _loadTranslationsJson() {
    try {
      const data = await _fetchTranslations();
      if (!data) return;
      /* Aplatir toutes les sections (sauf _meta, _fr_overrides, _i18n) dans DICT */
      Object.entries(data).forEach(([section, entries]) => {
        if (section === '_meta' || section === '_fr_overrides' || section === '_i18n' || section === '_servicesCatalog' || typeof entries !== 'object') return;
        Object.entries(entries).forEach(([fr, en]) => {
          DICT[fr] = en;
          const norm = fr.replace(/\s+/g, ' ').trim();
          DICT_NORM[norm] = en;
        });
      });
      /* Charger la section _i18n : clés sémantiques → { fr, en } */
      if (data._i18n && typeof data._i18n === 'object') {
        Object.entries(data._i18n).forEach(([key, val]) => {
          if (val && typeof val === 'object') _i18nData[key] = val;
        });
      }
      /* Charger les overrides FR (textes visibles par les visiteurs francophones) */
      if (data._fr_overrides && typeof data._fr_overrides === 'object') {
        Object.entries(data._fr_overrides).forEach(([orig, display]) => {
          FR_OVERRIDES[orig.trim()]  = display;
          FR_OVERRIDES_NORM[normWS(orig)] = display;
        });
      }
      _jsonLoaded = true;
      console.group('[i18n] translations chargées');
      console.log('DICT entries:', Object.keys(DICT).length);
      console.log('FR_OVERRIDES:', Object.keys(FR_OVERRIDES).length,
        Object.keys(FR_OVERRIDES).length > 0 ? Object.keys(FR_OVERRIDES).slice(0, 5) : '(aucun)');
      console.log('_i18nData entries:', Object.keys(_i18nData).length);
      console.log('lang actuelle:', currentLang);
      console.groupEnd();
      /* Re-appliquer la langue : data-i18n + traductions EN + overrides FR */
      setLang(currentLang);
    } catch (e) {
      console.error('[i18n] _loadTranslationsJson error:', e);
    }
  }

  /* -----------------------------------------------------------------------
   *  Dictionary: French → English
   *  Keys are the exact trimmed text content as it appears in the DOM.
   *  Matching is done after `.trim()` so leading/trailing whitespace from
   *  the HTML indentation is irrelevant.
   *  Note: overridden at runtime by translations.json if available.
   * --------------------------------------------------------------------- */
  const DICT = {
    // Atelier catalogue: product details, preview and request flow.
    "Vos photos, autrement.": "Your photos, reimagined.",
    "Choisissez un support. Retrouvez votre photo. Imaginez le résultat.": "Choose a product. Pick your photo. See it come to life.",
    "Simulation du produit": "Product preview",
    "Simulation indicative · cadrage et rendu validés avant impression.": "Illustrative preview · crop and finish approved before printing.",
    "Aperçu recadré": "Cropped preview",
    "PERSONNALISER": "CUSTOMIZE",
    "Ajuster la photo": "Adjust photo",
    "Glissez l’image dans le cadre. Le cadrage reste propre à cette photo.": "Drag the image inside the frame. Its crop is saved with this photo.",
    "Glissez la photo pour la recadrer": "Drag the photo to crop it",
    "Recadrer ou détourer": "Crop or cut out",
    "Recadrer / texte": "Crop / caption",
    "Recadrer": "Crop",
    "Personnaliser · ": "Customize · ",
    "Zoom": "Zoom",
    "Réinitialiser le cadrage": "Reset crop",
    "Détourer la personne": "Cut out person",
    "Restaurer l’arrière-plan": "Restore background",
    "Le modèle se télécharge au premier clic. La photo reste dans votre navigateur.": "The model downloads on first use. Your photo stays in your browser.",
    "Texte sous la photo": "Text below the photo",
    "Texte sur la coque": "Text on the case",
    "Texte sur cette page": "Text on this page",
    "Facultatif · 60 caractères max.": "Optional · up to 60 characters.",
    "Ex. Été 2026": "E.g. Summer 2026",
    "Appliquer": "Apply",
    "Détourage appliqué à cet aperçu.": "Cutout applied to this preview.",
    "Chargement du modèle de détourage…": "Loading the cutout model…",
    "Détection de la personne…": "Finding the person…",
    "Détourage prêt · aperçu local à valider.": "Cutout ready · review the local preview.",
    "Détourage impossible ici. Vérifiez la connexion ou gardez le cadrage seul.": "Cutout could not run here. Check the connection or keep the crop only.",
    "Arrière-plan d’origine restauré.": "Original background restored.",
    "Cette photo est déjà utilisée dans une autre case.": "This photo is already used in another slot.",
    "cadrage ": "crop ",
    "texte : ": "text: ",
    "détourage personne (aperçu local à valider)": "person cutout (local preview to approve)",
    "Format / modèle": "Size / model",
    "Le produit en détail": "Product details",
    "Fabrication à la demande · validation avant paiement": "Made to order · approval before payment",
    "Demander la validation": "Request approval",
    "Demande sans paiement. Livraison et total définitif confirmés avant règlement.": "No payment taken. Shipping and final total confirmed before payment.",
    "L’Atelier se prépare.": "The Atelier is getting ready.",
    "Revenez bientôt découvrir les créations disponibles.": "Come back soon to discover the available creations.",
    "Impression poster": "Photo poster",
    "Tirage premium": "Premium print",
    "Coque de téléphone": "Phone case",
    "Calendrier": "Calendar",
    "Calendrier mural": "Wall calendar",
    "Dès": "From",
    "Modèle de téléphone": "Phone model",
    "Format": "Size",
    "Téléphone non inclus. Découpes selon le modèle.": "Phone not included. Cutouts vary by model.",
    "Exemple de page · composition annuelle à valider.": "Sample page · yearly layout subject to approval.",
    "Tirage seul · cadre non inclus.": "Print only · frame not included.",
    "Aperçu indisponible pour ce produit.": "Preview unavailable for this product.",
    "Les créations reviennent bientôt. Retrouvez les photographies dans la galerie.": "Creations will be back soon. Explore the photographs in the gallery.",
    "Le catalogue a changé. Retirez les articles concernés puis ajoutez-les à nouveau.": "The catalog has changed. Remove affected items and add them again.",
    "Janvier": "January",
    "Catalogue indisponible.": "Catalog unavailable.",
    "Réessayez dans un instant.": "Please try again shortly.",
    "Le catalogue est temporairement indisponible.": "The catalog is temporarily unavailable.",
    "Aucun produit actif": "No active products",
    "Aperçu du produit": "Product preview",
    "Configurer le produit": "Configure your product",
    "Produit précédent": "Previous product",
    "Produit suivant": "Next product",
    "Ouvrir le panier": "Open cart",
    "Fermer le panier": "Close cart",
    "Votre panier est vide.": "Your cart is empty.",
    "Ajoutez un produit pour commencer.": "Add a product to get started.",
    "Ajouté au panier": "Added to cart",
    "Retirer": "Remove",
    "Total": "Total",
    "Quantité": "Quantity",
    "Simulation : ": "Preview: ",
    "Choisir dans mes favoris": "Choose from my favorites",
    "Impossible de charger vos favoris.": "Unable to load your favorites.",
    "Demande de création L’Atelier": "Atelier creation request",
    "Référence photo": "Photo reference",
    "Référence produit": "Product reference",
    "Total produits indicatif": "Indicative product total",
    "Merci de confirmer le cadrage, les frais de livraison et le total avant paiement.": "Please confirm the crop, shipping costs and total before payment.",
    "Votre photographie sur un papier Fine Art mat de 200 g/m². Un tirage seul, à glisser dans le cadre de votre choix.": "Your photograph on 200 gsm matte fine art paper. A print ready for the frame of your choice.",
    "60 × 90 cm · paysage": "60 × 90 cm · landscape",
    "Papier Fine Art mat · 200 g/m²\nFormat 60 × 90 cm · orientation paysage\nLivré sans cadre. Cadrage et éventuelle bordure validés avant impression.": "Matte fine art paper · 200 gsm\n60 × 90 cm · landscape orientation\nFrame not included. Crop and any border approved before printing.",
    "30 × 40 cm · paysage": "30 × 40 cm · landscape",
    "Papier Fine Art mat · 200 g/m²\nFormat 30 × 40 cm · orientation paysage\nLivré sans cadre. Cadrage et éventuelle bordure validés avant impression.": "Matte fine art paper · 200 gsm\n30 × 40 cm · landscape orientation\nFrame not included. Crop and any border approved before printing.",
    "40 × 50 cm · paysage": "40 × 50 cm · landscape",
    "Papier Fine Art mat · 200 g/m²\nFormat 40 × 50 cm · orientation paysage\nLivré sans cadre. Cadrage et éventuelle bordure validés avant impression.": "Matte fine art paper · 200 gsm\n40 × 50 cm · landscape orientation\nFrame not included. Crop and any border approved before printing.",
    "Une grande photo pour habiller votre intérieur. Impression couleur sur papier mat de 170 g/m², livrée sans cadre.": "A large photograph for your space. Full-color printing on 170 gsm matte paper, supplied unframed.",
    "30 × 40 cm · portrait": "30 × 40 cm · portrait",
    "Papier mat · 170 g/m²\n30 × 40 cm · orientation portrait\nImpression recto. Cadre et accroche non inclus.": "Matte paper · 170 gsm\n30 × 40 cm · portrait orientation\nSingle-sided print. Frame and hanging hardware not included.",
    "Votre photo sur une coque Tough à finition brillante. Choisissez précisément votre modèle de téléphone avant de composer votre création.": "Your photograph on a glossy Tough case. Choose your exact phone model before creating your design.",
    "iPhone 14 · Tough brillante": "iPhone 14 · glossy Tough",
    "Compatible iPhone 14 uniquement\nCoque Tough · finition brillante · base blanche\nImpression personnalisée. Téléphone non inclus. Découpes adaptées au modèle ; simulation indicative.": "Compatible with iPhone 14 only\nTough case · glossy finish · white base\nPersonalized print. Phone not included. Model-specific cutouts; illustrative preview.",
    "iPhone 15 · Tough brillante": "iPhone 15 · glossy Tough",
    "Compatible iPhone 15 uniquement\nCoque Tough · finition brillante · base blanche\nImpression personnalisée. Téléphone non inclus. Découpes adaptées au modèle ; simulation indicative.": "Compatible with iPhone 15 only\nTough case · glossy finish · white base\nPersonalized print. Phone not included. Model-specific cutouts; illustrative preview.",
    "iPhone 16 · Tough brillante": "iPhone 16 · glossy Tough",
    "Compatible iPhone 16 uniquement\nCoque Tough · finition brillante · base blanche\nImpression personnalisée. Téléphone non inclus. Découpes adaptées au modèle ; simulation indicative.": "Compatible with iPhone 16 only\nTough case · glossy finish · white base\nPersonalized print. Phone not included. Model-specific cutouts; illustrative preview.",
    "Vos images au fil des mois. Calendrier mural A4 sur papier satiné de 250 g/m², avec reliure métallique et crochet de suspension.": "Your images throughout the year. An A4 wall calendar on 250 gsm silk paper, with wire binding and a hanging hook.",
    "A4 · 14 pages": "A4 · 14 pages",
    "21 × 29,7 cm · orientation portrait\nPapier satiné 250 g/m² · 14 pages / 7 feuilles recto verso\nAnnée, photos et composition des mois à définir ensemble avant impression. L’aperçu montre une page exemple.": "21 × 29.7 cm · portrait orientation\n250 gsm silk paper · 14 pages / 7 double-sided sheets\nYear, photographs and monthly layout agreed before printing. The preview shows a sample page.",
    "Chargement du catalogue…": "Loading catalog…",
    "Photos enregistrées dans votre espace": "Photos saved in your account",
    "Choisir une photo favorite": "Choose a favorite photo",
    "Ajouter des photos aux favoris": "Add photos to favorites",
    "Ajouter au panier": "Add to cart",
    "Catalogue": "Catalog",
    "Photo sélectionnée": "Selected photo",
    "Aperçu du tirage photo": "Photo print preview",
    "Chargement de vos favoris…": "Loading your favorites…",
    "Connectez-vous pour retrouver vos favoris.": "Sign in to find your favorites.",
    "Vos photos favorites": "Your favorite photos",
    "Connectez-vous pour choisir une photographie enregistrée.": "Sign in to choose a saved photograph.",
    "Aucune photo favorite.": "No favorite photos yet.",
    "Ajoutez un cœur sur une photo de la galerie, puis revenez ici.": "Favorite a photo in the gallery, then come back here.",
    "Photo favorite": "Favorite photo",
    "VOTRE ESPACE": "YOUR ACCOUNT",
    "Tirage photo": "Photo print",
    "Impression haute qualité sur papier mat.": "High-quality print on matte paper.",
    "Votre photographie imprimée sur un papier premium, prête à encadrer ou à offrir.": "Your photograph printed on premium paper, ready to frame or gift.",
    "Panier": "Cart",
    "Fermer": "Close",
    "Qté": "Qty",
    "Photo choisie": "Selected photo",

    /* ═══ Navigation / topbar ═══ */
    "Prestataire de services de communication": "Communication services provider",
    "Accueil": "Home",
    "Expériences": "Experience",
    "Services": "Services",
    "Portfolio": "Portfolio",
    "Photographie": "Photography",
    "L'Atelier": "The Atelier",
    "L'Atelier.": "The Atelier.",
    "L'Atelier | MS Comm'": "The Atelier | MS Comm'",
    "L'atelier": "The Atelier",
    "Ouvrir L'atelier": "Open The Atelier",
    "Contact": "Contact",
    "Demander un devis": "Request a quote",
    "Projet design": "Design project",
    "Projet photo": "Photo project",
    "Parcours & expériences": "Journey & experience",
    "Les projets qui ont construit mon regard et ma méthode.": "Projects that shaped my eye and method.",
    "Menu": "Menu",
    "création physique": "physical creation",
    "Une photo vous plaît ? Donnez-lui une autre vie.": "Love a photo? Give it another life.",
    "Choisir une photo": "Choose a photo",
    "Voir les idées merch": "See merch ideas",
    "Préparer une création": "Prepare a creation",
    "Mes créations enregistrées": "My saved creations",
    "Réglages": "Settings",
    "Support": "Product",
    "Format": "Format",
    "Tourner": "Rotate",
    "Réinitialiser": "Reset",
    "Prêt à produire ?": "Ready to produce?",
    "Enregistrer la création": "Save creation",
    "Préparer la mise en vente": "Prepare for sale",
    "Ce que vous pouvez proposer": "What you can offer",
    "Mes dernières créations": "My latest creations",
    "Ouvrir L’atelier": "Open The Atelier",
    "PHOTO EDITION · MS COMM'": "PHOTO EDITION · MS COMM'",
    "La photo,": "The photo,",
    "hors écran.": "off screen.",
    "Tirages, coques et calendriers pensés comme des pièces photo. Choisissez une image, choisissez un objet, puis vendez sans stock grâce à l'impression à la demande.": "Prints, phone cases and calendars designed as photo pieces. Choose an image, choose an object, then sell without inventory through print-on-demand.",
    "Voir la collection": "View the collection",
    "Production à la demande · France & Europe": "Print-on-demand · France & Europe",
    "SHOP THE FRAME": "SHOP THE FRAME",
    "Une collection courte, avec de vraies marges.": "A tight collection, with real margins.",
    "Prix publics conseillés pour lancer la gamme. Le fournisseur fabrique et expédie ; MS Comm' garde la direction artistique.": "Suggested retail prices to launch the range. The supplier prints and ships; MS Comm' keeps the art direction.",
    "Tirage photo": "Photo print",
    "Poster photo": "Photo poster",
    "Coque de téléphone": "Phone case",
    "Calendrier photo": "Photo calendar",
    "Quel site choisir ?": "Which production site?",
    "Trois options sérieuses selon le produit, la zone de livraison et la marge recherchée.": "Three serious options based on product, delivery zone and target margin.",
    "Le tableau des coûts": "Cost comparison",
    "Une lecture rapide pour choisir le fournisseur selon ton produit et ta livraison en Europe.": "A quick view to choose a supplier for your product and European delivery.",
    "Base fournisseur · hors TVA": "Supplier base cost · excl. VAT",
    "Fournisseur": "Supplier",
    "Tirage photo": "Photo print",
    "Poster": "Poster",
    "Coque": "Phone case",
    "Calendrier": "Calendar",
    "Livraison Europe": "European shipping",
    "Meilleur usage": "Best for",
    "Premium photo": "Premium photo",
    "Production locale": "Local production",
    "Catalogue merch": "Merch catalog",
    "Choix de fournisseurs": "Provider marketplace",
    "papier fine art": "fine art paper",
    "selon format": "by format",
    "tough case": "tough case",
    "A4 / A5": "A4 / A5",
    "Calculée au checkout": "Calculated at checkout",
    "selon pays, taille et atelier": "by country, size and facility",
    "Tirages premium": "Premium prints",
    "qualité photo et production EU": "photo quality and EU production",
    "réseau local": "local network",
    "produit moyen": "average product",
    "250+ partenaires dans 32 pays": "250+ partners in 32 countries",
    "Calendriers": "Calendars",
    "Sur devis": "Quote required",
    "catalogue variable": "catalog varies",
    "selon produit": "by product",
    "coût variable": "variable cost",
    "Merch large": "Broad merch",
    "coques, posters, textile": "cases, posters, apparel",
    "Variable": "Variable",
    "selon partenaire": "by provider",
    "format / partenaire": "format / provider",
    "barème du partenaire": "provider rate",
    "Tester le marché": "Test the market",
    "1 300+ produits, sans stock": "1,300+ products, no inventory",
    "Comparatif indicatif des coûts de production et d'expédition": "Indicative comparison of production and shipping costs",
    "Les montants fournisseur sont des repères publics, hors taxes et hors éventuels frais de plateforme. Prodigi et Printify calculent souvent le transport après choix du pays, du format et du partenaire. Vérifie toujours le total livré avant publication.": "Supplier amounts are public reference points, excluding taxes and possible platform fees. Prodigi and Printify often calculate shipping after you choose the country, format and provider. Always check the delivered total before publishing.",
    "Composer avant de vendre.": "Compose before selling.",
    "Choisissez une photo, testez le support et sauvegardez l'idée dans votre profil.": "Choose a photo, test the product and save the idea in your profile.",
    "Mes créations": "My creations",
    "L'atelier": "The studio",
    "L'atelier.": "The studio.",
    "Vos photos favorites deviennent des objets à garder ou offrir.": "Turn your favorite photos into objects to keep or gift.",
    "Chargement du catalogue…": "Loading catalog…",
    "Choisir dans mes favoris": "Choose from my favorites",
    "Photos enregistrées dans votre espace": "Photos saved in your account",
    "Choisir une photo favorite": "Choose a favorite photo",
    "Ajouter des photos aux favoris": "Add photos to favorites",
    "Commande préparée · paiement après validation": "Order prepared · payment after approval",
    "Papier premium": "Premium paper",
    "Mat · sans cadre": "Matte · unframed",
    "Fine ou renforcée": "Slim or tough",
    "12 photographies": "12 photographs",
    "APERÇU": "PREVIEW",
    "Impression haute qualité sur papier mat.": "High-quality print on matte paper.",
    "Poster mat, livré roulé et protégé.": "Matte poster, shipped rolled and protected.",
    "Protection fine ou renforcée.": "Slim or tough protection.",
    "Douze photos, une pour chaque mois.": "Twelve photos, one for each month.",
    "PRODUIT SÉLECTIONNÉ": "SELECTED PRODUCT",
    "Votre photographie imprimée sur un papier premium, prête à encadrer ou à offrir.": "Your photograph printed on premium paper, ready to frame or gift.",
    "Une grande impression mate pour donner toute sa place à votre photographie.": "A large matte print that gives your photograph room to shine.",
    "Votre image sur une coque ajustée, avec une finition nette et résistante.": "Your image on a fitted case with a clean, durable finish.",
    "Un calendrier photo à offrir ou à garder, imprimé en petite série.": "A small-run photo calendar to keep or gift.",
    "Choisir une autre photo": "Choose another photo",
    "Ajouter au panier": "Add to cart",
    "Ajouté au panier": "Added to cart",
    "Paiement sécurisé · fabrication à la commande": "Secure payment · made to order",
    "Commande préparée · paiement après validation": "Order prepared · payment after approval",
    "VOTRE COMMANDE": "YOUR ORDER",
    "Votre panier est vide.": "Your cart is empty.",
    "Ajoutez un produit pour commencer.": "Add a product to get started.",
    "Retirer": "Remove",
    "Finaliser ma commande": "Complete my order",
    "Envoyer ma commande": "Send my order",
    "Les frais de livraison sont confirmés avant paiement.": "Shipping costs are confirmed before payment.",
    "Ouvrir le panier": "Open cart",
    "Fermer le panier": "Close cart",
    "Produit précédent": "Previous product",
    "Produit suivant": "Next product",
    "Configurer le produit": "Configure product",
    "Aperçu du produit": "Product preview",
    "Catalogue": "Catalog",
    "Photo sélectionnée": "Selected photo",
    "Sélection MS Comm'": "MS Comm' selection",
    "Quantité": "Quantity",
    "Aperçu du tirage photo": "Photo print preview",

    /* ═══ Faces tab (photos.html) ═══ */
    "Galerie": "Gallery",
    "Albums": "Albums",
    "Visages": "Faces",
    "Rechercher un nom…": "Search a name…",
    "Chargement…": "Loading…",
    "Aucun visage publié pour l'instant.": "No faces published yet.",
    "Aucun visage ne correspond à cette recherche.": "No face matches this search.",
    "Aucune personne pour l'instant.": "No people yet.",
    "Personne introuvable.": "Person not found.",
    "← Retour aux visages": "← Back to faces",
    "← Précédent": "← Previous",
    "Suivant →": "Next →",

    /* ═══ Footer ═══ */
    "MS Comm' — Melody. Tous droits réservés.": "MS Comm' — Melody. All rights reserved.",
    "MS Comm' — Tous droits réservés": "MS Comm' — All rights reserved",
    "Retour en haut": "Back to top",

    /* ═══ Gold <span> fragments / connectors ═══ */
    "Mes": "My",
    "Mon": "My",
    /* The contact H1 "Me <span class='gold'>Contacter</span>" splits into two
       text nodes. Mapping "Me" → "Contact" and "Contacter" → "me" restores
       the natural English word order while keeping the gold-span styling. */
    "Me": "Contact",
    "Contacter": "me",
    "Ma carte de": "My business",
    "visite": "card",
    "Carte de": "Business",
    "Créations": "Creations",
    "contenu": "content",
    "confiance": "trust",
    "briller": "shine",
    "collaborer": "collaborate",
    "proposent": "offer",
    "propose": "offer",
    "Tarifs": "Pricing",
    "Tennis de Table": "Table Tennis",
    "Pongiste": "Pongiste",
    "Effect": "Effect",
    "Lebrun": "Lebrun",
    "Pongistic": "Pongistic",
    "Réalisations": "Work",
    "à la carte": "à la carte",
    "lancement": "launch",
    "spéciaux": "special",
    "sur mesure": "tailored",

    /* ═══ INDEX.HERO / HERO / ABOUT ═══ */
    "Melody": "Melody",
    "Votre image,": "Your image,",
    "notre mission.": "our mission.",
    "Votre histoire,": "Your story,",
    "notre création.": "our creation.",
    "Réseaux sociaux, montage vidéo, photographie, identité visuelle, événementiel…\n              Je vous accompagne pour faire briller votre univers.":
      "Social media, video editing, photography, visual identity, events… I help you make your world shine.",
    "Découvrir mes services": "Discover my services",
    "Parlons de votre projet": "Let's talk about your project",

    /* Stats */
    "5+": "5+",
    "Années d'expérience": "Years of experience",
    "6": "6",
    "Projets marquants": "Notable projects",
    "24h / 48h": "24h / 48h",
    "Réactivité": "Response time",
    "100%": "100%",
    "Créativité & passion": "Creativity & passion",

    /* About */
    "Bienvenue chez": "Welcome to",
    "Je m'appelle Melody. Depuis 5 ans, j'accompagne marques, clubs de sport, athlètes et entrepreneurs\n              à développer une communication qui leur ressemble et qui attire leur audience.":
      "I'm Melody. For 5 years, I've been helping brands, sports clubs, athletes and entrepreneurs develop communication that reflects who they are and attracts their audience.",
    "Passionnée de création, je mets mon expertise au service de votre image pour vous aider\n              à vous démarquer et à faire grandir vos projets.":
      "Passionate about creation, I put my expertise at the service of your image to help you stand out and grow your projects.",
    "Mon objectif ? Vous faire briller, quel que soit votre univers : sport, musique, restauration, beauté…":
      "My goal? To make you shine, whatever your world: sport, music, food, beauty…",
    "Et j'ai à cœur de construire des collaborations durables, basées sur la confiance et des résultats concrets.":
      "And I'm committed to building lasting collaborations based on trust and concrete results.",

    /* Skills */
    "Réseaux sociaux": "Social media",
    "Montage vidéo": "Video editing",
    "Identité visuelle": "Visual identity",
    "Création de contenu": "Content creation",
    "Événementiel": "Events",

    /* Section headers */
    "5 ans de projets dans le sport, les médias, et l'événementiel.":
      "5 years of projects in sport, media and events.",
    "5 ans de projets marquants dans le sport, les médias et l'événementiel.":
      "5 years of notable projects in sport, media and events.",
    "Affiches, posts, articles, journaux, vidéos — un aperçu de mon travail.":
      "Posters, posts, articles, journals, videos — a glimpse of my work.",
    "Affiches, posts, articles, journaux, vidéos — une sélection de mes réalisations.":
      "Posters, posts, articles, journals, videos — a selection of my work.",
    "Ce que je": "What I",
    "Templates, chartes graphiques, flyers, affiches, photos, réels, gestion de réseaux sociaux…":
      "Templates, brand guidelines, flyers, posters, photos, reels, social media management…",
    "Des solutions adaptées à chaque univers.":
      "Solutions tailored to every world.",
    "Ils m'ont fait": "They trusted",
    "Des retours clients authentiques.": "Authentic client feedback.",
    "Leurs mots, ma plus belle carte de visite.": "Their words, my finest business card.",
    "Avis précédent": "Previous review",
    "Avis suivant": "Next review",
    "Contrôles des avis": "Reviews controls",
    "Avis clients, défilement horizontal": "Customer reviews, horizontal scroll",

    /* Experiences card heads (shared labels on multiple pages) */
    "Auto-entrepreneur": "Freelance",
    "Responsable communication marketing": "Head of marketing communication",
    "Community Manager": "Community Manager",
    "Alternante": "Apprentice",
    "Communication": "Communication",
    "Créatrice et Rédactrice de journal": "Journal founder and editor",
    "Responsable Réseaux sociaux": "Social media manager",
    "Alexis Lebrun": "Alexis Lebrun",
    "Alexis Lebrun · Top 20 mondial": "Alexis Lebrun · Top 20 world",
    "Paris 13 Tennis de Table": "Paris 13 Table Tennis",
    "Ping Pang Paris": "Ping Pang Paris",
    "Le Journal du Pongiste": "Le Journal du Pongiste",
    "French Ping": "French Ping",
    "août 2025 — aujourd'hui": "August 2025 — today",
    "juin 2024 — aujourd'hui · 1 an 10 mois": "June 2024 — today · 1 year 10 months",
    "sept. 2023 — août 2025 · 2 ans": "Sept. 2023 — Aug. 2025 · 2 years",
    "janv. 2023 — mars 2024 · 1 an 3 mois": "Jan. 2023 — March 2024 · 1 year 3 months",
    "août 2022 — juil. 2023 · 1 an": "Aug. 2022 — July 2023 · 1 year",
    "févr. 2022 — août 2023 · 1 an 7 mois": "Feb. 2022 — Aug. 2023 · 1 year 7 months",
    "oct. 2021 — août 2023 · 1 an 11 mois": "Oct. 2021 — Aug. 2023 · 1 year 11 months",
    "oct. 2021 — août 2023": "Oct. 2021 — Aug. 2023",

    "Prestations de communication : templates, chartes graphiques, réseaux sociaux, photos et vidéos.":
      "Communication services: templates, brand guidelines, social media, photos and videos.",
    "Pilotage de la communication digitale et globale du club : gestion des réseaux sociaux, création de contenus engageants (matchs, compétitions, événements). Développement de partenariats et actions de sponsoring.":
      "Leading the club's digital and overall communication: social media management, engaging content creation (matches, competitions, events). Developing partnerships and sponsorship actions.",
    "Page professionnelle d'un pongiste de haut niveau. Création de contenu, photographie, rédaction.":
      "Professional page of a top-level table tennis player. Content creation, photography, writing.",

    /* Exp tags (tags also on experiences page) */
    "Production photo/vidéo": "Photo/video production",
    "Sponsoring": "Sponsoring",
    "Couverture sportive": "Sports coverage",
    "Community management": "Community management",
    "Image de marque": "Brand image",
    "Prestation de service de communication": "Communication service",
    "Interviews": "Interviews",
    "Couverture événementielle": "Event coverage",
    "Création vidéo": "Video creation",
    "Rédaction d'articles": "Article writing",
    "Mise en page": "Layout",
    "Ligne éditoriale": "Editorial line",
    "Gestion de diffusion": "Distribution management",
    "Production de contenu": "Content production",

    /* Voir ... links */
    "Voir toutes mes expériences →": "See all my experience →",
    "Voir tout le portfolio →": "See full portfolio →",
    "Voir mes réalisations": "See my work",
    "Voir mes services": "See my services",
    "Voir la galerie photo complète →": "See the full photo gallery →",

    /* Service preview cards on index */
    "À la carte": "À la carte",
    "dès 10€": "from €10",
    "par prestation": "per service",
    "Template Story / Publication": "Story / Post template",
    "Création d'affiches": "Poster creation",
    "En savoir plus": "Learn more",
    "Packs de lancement": "Launch packs",
    "dès 95€": "from €95",
    "par pack": "per pack",
    "Pack Réseaux Sociaux Starter": "Social Media Starter Pack",
    "Pack Réseaux Sociaux Boost": "Social Media Boost Pack",
    "Pack Identité Visuelle": "Visual Identity Pack",
    "Packs spéciaux": "Special packs",
    "dès 170€": "from €170",
    "par univers": "per world",
    "Pack Sportif": "Sports Pack",
    "Pack Beauté / Bien-être": "Beauty / Wellness Pack",
    "Pack Restaurant": "Restaurant Pack",
    "Pack Événement": "Event Pack",
    "Photographie événementielle": "Event photography",

    /* Index CTA final */
    "Prêt·e à": "Ready to",
    "Décrivez votre projet et je vous répondrai rapidement. Ensemble, faisons rayonner votre image.":
      "Describe your project and I'll reply quickly. Together, let's make your image shine.",
    "Me contacter": "Contact me",
    "Suivre sur Instagram": "Follow on Instagram",

    /* ═══ Services page ═══ */
    "Des solutions adaptées à chaque univers — sport, musique, restauration, beauté et plus encore.":
      "Solutions tailored to every world — sport, music, food, beauty and more.",
    "Prestations": "Services",
    "Des créations rapides et accessibles, en toute cohérence visuelle.":
      "Quick and accessible creations, with full visual consistency.",

    "Template Story*": "Story Template*",
    "Template Publication*": "Post Template*",
    "Template Story": "Story Template",
    "Template Publication": "Post Template",
    "Montage vidéo (type réels)": "Video editing (reels)",
    "Montage vidéo": "Video editing",
    "Charte graphique": "Brand guidelines",
    "Carte de visite recto": "Business card front",
    "+ verso": "+ back",
    "Supports à imprimer": "Print materials",
    "Création d'affiches / flyers": "Poster / flyer creation",
    "Carte de restaurant ou de prestations": "Restaurant / services menu",
    "Carte de fidélité": "Loyalty card",
    "Roll up": "Roll-up",
    "Photographies": "Photography",
    "Toutes les photos sont livrées retouchées": "All photos are delivered retouched",
    "1 photo": "1 photo",
    "10 photos": "10 photos",
    "20 photos ou plus": "20 photos or more",
    "10€ / unité": "€10 / unit",
    "Photo d'événement": "Event photography",
    "Prix à discuter": "Price to discuss",
    "Packs": "Packs",

    "*Personnalisation par MS Comm' en supplément.": "*Additional customisation by MS Comm' at extra cost.",
    "Tarifs indiqués hors frais d'impression et de déplacement — voir CGV.":
      "Prices exclude printing and travel fees — see T&Cs.",
    "Personnalisation de packs possible : remplacez un élément du pack par un autre service équivalent.":
      "Packs can be customised: swap any pack item for another equivalent service.",

    "Plus d'impact, moins de budget — démarrez fort.":
      "More impact, less budget — start strong.",
    "pack complet": "complete pack",
    "1 template story*": "1 story template*",
    "1 template publication": "1 post template",
    "1 montage vidéo type réel": "1 reel-style video edit",
    "3 templates story*": "3 story templates*",
    "2 templates publications*": "2 post templates*",
    "2 montages vidéo type réels": "2 reel-style video edits",
    "Carte de visite recto": "Business card front",
    "Charte graphique complète": "Complete brand guidelines",
    "Choisir ce pack": "Choose this pack",
    "Votre univers, sur mesure — faites briller chaque projet.":
      "Your world, tailored — make every project shine.",
    "1 template story* Compétition": "1 Competition story template*",
    "1 template Story Matchs": "1 Match Story template",
    "1 Publication Récap": "1 Recap post",
    "3 montages type réel": "3 reel-style edits",
    "Pack Beauté & Bien-être": "Beauty & Wellness Pack",
    "Carte de prestations": "Services menu",
    "2 templates Story": "2 Story templates",
    "1 Publication": "1 Post",
    "1 Montage vidéo type réel": "1 reel-style video edit",
    "Pack Restauration": "Restaurant Pack",
    "Carte de restaurant": "Restaurant menu",
    "1 carte de fidélité": "1 loyalty card",
    "1 Template Story*": "1 Story Template*",
    "Affiche ou flyer": "Poster or flyer",
    "1 Story vidéo ou réel": "1 video Story or reel",

    "Accompagnement": "Premium",
    "Gestion de réseaux sociaux, stratégie de contenu, reporting mensuel.":
      "Social media management, content strategy, monthly reporting.",
    "Accompagnement Premium": "Premium Support",
    "Sur devis": "On request",
    "engagement mensuel": "monthly engagement",
    "Gestion complète des réseaux sociaux": "Complete social media management",
    "Stratégie éditoriale mensuelle": "Monthly editorial strategy",
    "Création de contenus (posts, stories, réels)": "Content creation (posts, stories, reels)",
    "Accompagnement & conseils personnalisés": "Personalised support & advice",
    "Disponibilité et réactivité": "Availability and responsiveness",
    "Demander un devis personnalisé": "Request a personalised quote",

    "Une question ?": "A question?",
    "Tarifs indicatifs et personnalisables — contactez-moi pour un devis sur mesure.":
      "Indicative and customisable pricing — contact me for a tailored quote.",

    /* ═══ Portfolio page ═══ */
    "Print": "Print",
    "Affiches de matchs, stories, contenus jour de compétition et réseaux sociaux.":
      "Match posters, stories, competition-day content and social media.",
    "Communication digitale, vidéos, visuels et couverture sportive d'un athlète olympique.":
      "Digital communication, videos, visuals and sports coverage of an Olympic athlete.",
    "Affiches, flyers, cartes de visite et identité visuelle pour divers clients.":
      "Posters, flyers, business cards and visual identities for various clients.",
    "Affiches, flyers, cartes de visite, identité visuelle.":
      "Posters, flyers, business cards, visual identity.",
    "Création visuelle": "Visual creation",
    "Affiche": "Poster",
    "Publication Interview": "Interview post",
    "Création": "Creation",
    "Réels": "Reels",
    "Tournage & montage vidéo": "Shooting & video editing",
    "Entrainement": "Training",
    "Trickshot": "Trickshot",
    "Compétition": "Competition",
    "Interview": "Interview",
    "Interview Bénévoles": "Volunteers Interview",
    "Tournage et montage": "Shooting and editing",
    "Réel": "Reel",
    "Immersion compétition": "Competition immersion",
    "Community management pour un pongiste pro — médaillé olympique.":
      "Community management for a pro table tennis player — Olympic medalist.",
    "Affiches de matchs, stories, contenus jour de compétition.":
      "Match posters, stories, competition-day content.",
    "Affiche de match": "Match poster",
    "Roll-up": "Roll-up",
    "Temps forts": "Highlights",
    "Créatrice de": "Content",
    "Lifestyle, beauté & matcha • Création de contenu & collaborations.":
      "Lifestyle, beauty & matcha • Content creation & collaborations.",
    "Tiktok:": "TikTok:",
    "Collaboration commerciale": "Commercial collaboration",
    "Inviation": "Invitation",
    "Le 19ème (brunch à Montpellier)": "Le 19ème (brunch in Montpellier)",
    "Tournage et montage vidéo, contenus dynamiques pour les réseaux.":
      "Shooting and video editing, dynamic content for social media.",
    "Championnats de France": "French Championships",
    "Articles, posts historiques, contenu éditorial et rédaction.":
      "Articles, historical posts, editorial content and writing.",
    "Article - Alexis Lebrun, 1er français à remporter 2 titres de Champion d'Europe sur la même édition":
      "Article - Alexis Lebrun, first Frenchman to win 2 European Champion titles in the same edition",
    "Article - La France candidate pour accueillir les Championnats du Monde 2027":
      "Article - France bids to host the 2027 World Championships",
    "Interview - L'inspirante histoire de Tigran Tsitoghdzyan":
      "Interview - The inspiring story of Tigran Tsitoghdzyan",
    "Aperçu posts Ping Pang": "Ping Pang posts preview",
    "Posts Ping Pang 7 à 12": "Ping Pang posts 7 to 12",
    "Posts Ping Pang c3": "Ping Pang posts c3",
    "Journal mensuel récapitulant l'actualité du tennis de table français.":
      "Monthly journal recapping the French table tennis news.",
    "→ Lire les 12 éditions": "→ Read the 12 editions",
    "Couverture - Janvier 2023": "Cover - January 2023",
    "Extrait": "Extract",
    "Découvrez mes photos et retouches.": "Discover my photos and retouching.",
    "Sport": "Sport",
    "Paysage": "Landscape",
    "Fermer": "Close",

    /* ═══ Experiences page ═══ */
    "Templates, cartes de visite, cartes de fidélité, chartes graphiques, flyers, affiches,\n              carte de restaurant, photos, réels…":
      "Templates, business cards, loyalty cards, brand guidelines, flyers, posters, restaurant menus, photos, reels…",
    "Projets d'accompagnement sur le long terme comme la gestion de réseaux sociaux":
      "Long-term support projects such as social media management",
    "Vous faire briller, quel que soit votre univers : sport, musique,\n              restauration, beauté…":
      "Making you shine, whatever your world: sport, music, food, beauty…",
    "Pilotage de la communication digitale et globale du club : gestion des réseaux sociaux, création de contenus engageants (matchs, compétitions, événements)":
      "Leading the club's digital and overall communication: social media management, engaging content creation (matches, competitions, events)",
    "Développement de partenariats et actions de sponsoring":
      "Developing partnerships and sponsorship actions",
    "Contribution à l'organisation d'événements et mise en place d'une stratégie de communication pour renforcer la visibilité et l'image du club":
      "Contributing to event organisation and putting in place a communication strategy to strengthen the club's visibility and image",
    "Production de contenus à forte valeur ajoutée : interviews, montage vidéo et couverture des compétitions sportives":
      "High-value content production: interviews, video editing and sports competition coverage",
    "Suivi des événements internationaux et création de contenus adaptés pour valoriser les performances et l'image du club":
      "Following international events and creating tailored content to showcase performances and the club's image",
    "Contribution à une communication réactive et immersive autour des temps forts sportifs":
      "Contributing to reactive and immersive communication around key sports moments",
    "Couverture terrain d'événements et compétitions telles que les Championnats de France avec production de contenus en temps réel":
      "On-the-ground coverage of events and competitions such as the French Championships with real-time content production",
    "Création de formats vidéo engageants (Reels Instagram) et montage dynamique adapté aux réseaux sociaux":
      "Creation of engaging video formats (Instagram Reels) and dynamic editing tailored to social media",
    "Mise en place d'une communication réactive visant à valoriser les moments clés et renforcer l'impact des événements":
      "Setting up reactive communication to highlight key moments and strengthen event impact",
    "Conception et développement d'un journal mensuel dédié à l'actualité du tennis de table français":
      "Design and development of a monthly journal dedicated to French table tennis news",
    "Production de contenus à forte valeur ajoutée : rédaction d'articles, interviews et mise en page éditoriale":
      "High-value content production: article writing, interviews and editorial layout",
    "Pilotage de la diffusion et gestion de la ligne éditoriale pour assurer cohérence et qualité des contenus":
      "Leading distribution and managing the editorial line to ensure content consistency and quality",
    "Lire les articles →": "Read the articles →",
    "Gestion et animation de la page Instagram": "Instagram page management and animation",
    "Création de contenus visuels et vidéos (montage, photographie) adaptés aux réseaux sociaux":
      "Creation of visual and video content (editing, photography) tailored to social media",
    "Contribution au développement de la visibilité et de l'engagement de la communauté":
      "Contributing to the development of visibility and community engagement",
    "Pilotage de la communication digitale d'un athlète de haut niveau, médaillé olympique":
      "Leading the digital communication of a top-level athlete, Olympic medalist",
    "Production de contenus : vidéos, visuels…": "Content production: videos, visuals…",
    "Couverture des compétitions et gestion de la communauté, avec un objectif de valorisation de l'image et des performances sportives":
      "Competition coverage and community management, to showcase image and sports performance",
    "Envie de": "Want to",
    "Découvrez mes services ou contactez-moi pour discuter de votre projet.":
      "Discover my services or contact me to discuss your project.",

    /* ═══ Contact page ═══ */
    "Et si on écrivait la suite ensemble ?": "Shall we write the next chapter together?",
    "Décrivez votre projet et je vous répondrai rapidement.":
      "Describe your project and I'll reply quickly.",
    "Discutons de votre": "Let's talk about your",
    "projet": "project",
    "Que vous ayez besoin d'un visuel ponctuel, d'un pack complet ou d'un accompagnement\n              sur le long terme, je suis là pour vous aider à briller.":
      "Whether you need a one-off visual, a full pack or long-term support, I'm here to help you shine.",
    "N'hésitez pas à me contacter !": "Feel free to get in touch!",
    "Paris · Montpellier · France": "Paris · Montpellier · France",
    "MS Comm' — Facebook": "MS Comm' — Facebook",
    "MS Comm' — LinkedIn": "MS Comm' — LinkedIn",
    "Envoyer un message": "Send a message",
    "Prestations souhaitées": "Requested services",
    "Ajoutez une ou plusieurs prestations pour préparer votre demande.": "Add one or more services to prepare your request.",
    "Aucune prestation sélectionnée pour le moment.": "No service selected yet.",
    "Ajouter une prestation": "Add a service",
    "Choisir une prestation…": "Choose a service…",
    "À la carte": "À la carte",
    "Ajouter": "Add",
    "Projet personnalisé": "Custom project",
    "Je préfère un projet personnalisé": "I prefer a custom project",
    "Nom": "Name",
    "Email": "Email",
    "Sujet": "Subject",
    "Message": "Message",
    "Votre nom": "Your name",
    "votre@email.com": "your@email.com",
    "Ex : Demande de devis Pack Sportif": "E.g. Sports Pack quote request",
    "Décrivez votre projet, vos objectifs, délais et budget estimé...":
      "Describe your project, goals, deadlines and estimated budget...",
    "Envoyer le message": "Send message",
    "Suivez": "Follow",
    "Retrouvez mes dernières créations et actualités sur les réseaux sociaux.":
      "Find my latest creations and news on social media.",
    "Instagram — MS Comm'": "Instagram — MS Comm'",
    "Instagram — Melody Sok": "Instagram — Melody Sok",
    "Instagram — Paris 13 TT": "Instagram — Paris 13 TT",
    "Instagram — Ping Pang": "Instagram — Ping Pang",
    "Facebook — MS Comm'": "Facebook — MS Comm'",
    "Carte de visite recto": "Business card front",
    "Carte de visite verso": "Business card back",

    /* ═══ Photos page ═══ */
    "Galerie": "Gallery",
    "Photo": "Photo",
    "Photographies sportives, portraits et moments d'exception.":
      "Sports photography, portraits and exceptional moments.",
    "Galerie": "Gallery",
    "Albums": "Albums",
    "Album privé": "Private album",
    "Mon espace": "My space",
    "Mes favoris": "My favourites",
    "Mes albums": "My albums",
    "Mes achats": "My purchases",
    "Mes albums partagés": "My shared albums",
    "Votre espace vous attend": "Your space is waiting",
    "Vos favoris": "Your favourites",
    "Vos achats": "Your purchases",
    "Vos albums partagés": "Your shared albums",
    "Créer mon espace": "Create my space",
    "Gérer mon compte": "Manage my account",
    "Partagé avec vous": "Shared with you",
    "Vos favoris, vos achats et les albums qui vous sont partagés — sur tous vos appareils.":
      "Your favourites, your purchases and the albums shared with you — on all your devices.",
    "Créez votre espace pour retrouver ici tout ce qui vous appartient, sur tous vos appareils :":
      "Create your space to find everything that belongs to you here, on all your devices:",
    "Aucun album partagé pour l'instant. Quand un album vous est attribué, il apparaît ici automatiquement — sans code à retenir.":
      "No shared album yet. When an album is assigned to you, it appears here automatically — with no code to remember.",
    "Aucun achat pour l'instant. Vos commandes apparaîtront ici automatiquement après paiement.":
      "No purchase yet. Your orders will appear here automatically after payment.",
    "Rechercher une photo ou un album...": "Search for a photo or an album...",
    "Tous les albums": "All albums",
    "Sans album": "No album",
    "Filtrer par album": "Filter by album",
    "Aucun album disponible.": "No album available.",
    "Aucune photo publique pour l'instant.": "No public photos yet.",
    "Aucune photo dans cet album.": "No photo in this album.",
    "Entrez le code reçu par email pour accéder à votre galerie.":
      "Enter the code received by email to access your gallery.",
    "Annuler": "Cancel",
    "Accéder": "Access",
    "Commander une impression": "Order a print",
    "Cette fonctionnalité est en cours de développement. Pour commander, contactez-nous en précisant la photo souhaitée.":
      "This feature is being developed. To order, contact us with the photo you'd like.",
    "Contacter MS Comm'": "Contact MS Comm'",
    "Partager": "Share",
    "Télécharger": "Download",
    "Panier": "Cart",
    "Votre panier est vide": "Your cart is empty",
    "Code promo": "Promo code",
    "Appliquer": "Apply",
    "Sous-total": "Subtotal",
    "Total": "Total",
    "Procéder au paiement": "Proceed to payment",
    "Privé": "Private",
    "Payant": "Paid",
    "Public": "Public",
    "Gratuit": "Free",
    "Aperçu": "Preview",
    "Avec filigrane": "With watermark",
    "Avec filigrane MS Comm’": "With MS Comm’ watermark",
    "Acheter l’original": "Buy the original",
    "Acheté": "Purchased",
    "Original": "Original",
    "Sans filigrane": "Without watermark",
    "Sans aucun filigrane": "Without any watermark",
    "Pleine résolution": "Full resolution",
    "Quel format vous convient ?": "Which format suits you?",
    "Télécharger gratuitement": "Download for free",
    "Créer avec cette photo": "Create with this photo",
    "Démarrer une création dans L’atelier.": "Start a creation in The Atelier.",
    "Personnaliser": "Personalize",
    "Le fichier original sera disponible au téléchargement après achat.": "The original file will be available to download after purchase.",
    "L’aperçu gratuit conserve le filigrane MS Comm’.": "The free preview keeps the MS Comm’ watermark.",
    "Votre photo, dans sa plus belle définition.": "Your photo, in its best resolution.",
    "Choisissez votre version :": "Choose your version:",
    "Aperçu gratuit avec filigrane": "Free watermarked preview",
    "Télécharger l’aperçu": "Download preview",
    "Télécharger l’aperçu (avec filigrane)": "Download preview (with watermark)",
    "Télécharger la photo": "Download photo",
    "(avec filigrane)": "(with watermark)",
    "(sans filigrane)": "(without watermark)",
    "Gratuit ·": "Free ·",
    "L’original sans filigrane est disponible après achat.": "The original without watermark is available after purchase.",
    "Acheter l’original (sans filigrane)": "Buy original (without watermark)",
    "Télécharger l’aperçu avec filigrane": "Download watermarked preview",
    "Ajouter l’original sans filigrane au panier": "Add original without watermark to cart",
    "Télécharger avec filigrane — gratuit :": "Download with watermark — free:",
    "Acheter sans filigrane": "Buy without watermark",
    "Débloque toutes les résolutions sans filigrane :": "Unlocks all resolutions without watermark:",
    "Imprimer": "Print",
    "Lien copié !": "Link copied!",
    "Erreur réseau": "Network error",
    "Code promo": "Promo code",

    /* ═══ Checkout page ═══ */
    "Récapitulatif & Paiement": "Summary & Payment",
    "Récapitulatif &": "Summary &",
    "Paiement": "Payment",
    "Retour à la galerie": "Back to gallery",
    "← Retour à la galerie": "← Back to gallery",
    "Commande reçue !": "Order received!",
    "Un email contenant votre lien de téléchargement vous a été envoyé.":
      "An email with your download link has been sent to you.",
    "Télécharger mes photos (.zip)": "Download my photos (.zip)",
    "Vos coordonnées": "Your details",
    "Prénom": "First name",
    "Nom": "Last name",
    "Email *": "Email *",
    "Téléphone": "Phone",
    "Marie": "Marie",
    "Dupont": "Doe",
    "marie.dupont@email.com": "marie.doe@email.com",
    "+33 6 12 34 56 78": "+33 6 12 34 56 78",
    "Mode DEBUG activé": "DEBUG mode enabled",
    "— aucun paiement réel ne sera effectué. Les photos seront téléchargeables gratuitement.":
      "— no real payment will be processed. Photos will be downloadable for free.",
    "Carte bancaire": "Credit card",
    "Payer": "Pay",
    "Paiement sécurisé — Stripe, chiffrement SSL 256 bits": "Secure payment — Stripe, 256-bit SSL encryption",
    "Votre sélection": "Your selection",
    "Aucun article.": "No item.",
    "Ajoutez des photos à votre sélection pour continuer.": "Add photos to your selection to continue.",
    "Voir les photos": "View photos",

    /* Offline banner (photos.html) */
    "Le serveur photo n'est pas disponible — démarrez": "The photo server is not available — start",
    "dans": "in",

    /* ═══ Page <title> tags ═══ */
    "MS Comm' | Communication Sportive, Média & Événementiel Paris | Melody":
      "MS Comm' | Sports, Media & Events Communication in Paris | Melody",
    "Services & Tarifs Communication Sportive | MS Comm' Paris | Melody":
      "Services & Pricing — Sports Communication | MS Comm' Paris | Melody",
    "Portfolio Communication Sportive | MS Comm' Paris | Créations Sport & Média":
      "Sports Communication Portfolio | MS Comm' Paris | Sport & Media Creations",
    "Expériences Communication Sportive | MS Comm' Paris | Melody":
      "Sports Communication Experience | MS Comm' Paris | Melody",
    "Contact Communication Sportive Paris | MS Comm' | Melody":
      "Contact — Sports Communication Paris | MS Comm' | Melody",
    "MS Comm' | Galerie Photo — Photographie Sportive & Événementielle":
      "MS Comm' | Photo Gallery — Sports & Event Photography",
    "MS Comm' — Récapitulatif & Paiement": "MS Comm' — Summary & Payment",

    /* ═══ Meta descriptions ═══ */
    "MS Comm' - Spécialiste en communication sportive, média et événementiel à Paris. Création de contenu, réseaux sociaux, photographie sportive, vidéo événementielle, identité visuelle pour clubs sportifs, athlètes et marques.":
      "MS Comm' — Sports, media and events communication specialist in Paris. Content creation, social media, sports photography, event video, visual identity for sports clubs, athletes and brands.",
    "Services MS Comm' Paris : templates réseaux sociaux sportifs, charte graphique club, photographie sportive, vidéo événementielle, accompagnement communication sportive. Tarifs compétitifs pour clubs et athlètes.":
      "MS Comm' Paris services: sports social media templates, club brand guidelines, sports photography, event video, sports communication support. Competitive pricing for clubs and athletes.",
    "Portfolio MS Comm' Paris : affiches sportives, posts réseaux sociaux sportifs, articles médias sportifs, photographie événementielle, vidéo sportive. Créations pour clubs, athlètes et événements sportifs.":
      "MS Comm' Paris portfolio: sports posters, sports social media posts, sports media articles, event photography, sports video. Creations for clubs, athletes and sports events.",
    "Parcours professionnel de Melody — 5 ans d'expériences en communication sport, média et événementiel à Paris. Alexis Lebrun, Paris 13 TT, Pongistic, Ping Pang Effect.":
      "Melody's professional journey — 5 years of experience in sports, media and events communication in Paris. Alexis Lebrun, Paris 13 TT, Pongistic, Ping Pang Effect.",
    "Contactez MS Comm' Paris pour vos projets de communication sportive, média et événementiel. Services pour clubs sportifs, athlètes, événements sportifs. Devis personnalisé.":
      "Contact MS Comm' Paris for your sports, media and event communication projects. Services for sports clubs, athletes, sporting events. Tailored quote.",
    "Découvrez la galerie photo de MS Comm' : photographies sportives, portraits, événements. Téléchargement disponible. Accès galerie privée pour les clients.":
      "Discover MS Comm's photo gallery: sports photography, portraits, events. Download available. Private gallery access for clients.",

    /* ═══ A few tiny stragglers ═══ */
    "Créatrice de contenu": "Content Creator",
    "Couverture": "Coverage",
    "Le serveur photo n'est pas disponible — démarrez node server.js dans photo-server/.":
      "The photo server is not available — start node server.js in photo-server/.",
    "MS Comm' — Créations": "MS Comm' — Creations",
    "Vous avez un": "You have a",
    "besoin précis ?": "specific need?",
    "Une idée, un objectif, un projet à lancer : parlons-en.": "An idea, a goal, a project to launch: let's talk.",
    "Développer mes réseaux sociaux": "Grow my social media",
    "Gestion, création de contenu, templates, Reels…": "Management, content creation, templates, Reels…",
    "Créer mon identité": "Build my identity",
    "Logo, charte graphique, couleurs, typographies…": "Logo, brand guidelines, colours, typefaces…",
    "Créer mes supports de communication": "Create my communication materials",
    "Flyers, affiches, cartes de visite, cartes de fidélité, menus…": "Flyers, posters, business cards, loyalty cards, menus…",
    "Mettre mon activité en valeur": "Showcase my business",
    "Photographie, événements, portraits, produits…": "Photography, events, portraits, products…",
    "Créer du contenu vidéo": "Create video content",
    "Reels, montage, vidéos événementielles…": "Reels, editing, event videos…",
    "Je lance mon entreprise": "I'm launching my business",
    "Pack de lancement complet.": "Complete launch pack.",
    "Services à la carte": "À la carte services",
    "Des créations rapides et, en toute cohérence visuelle.": "Quick creations with complete visual consistency.",
    "Réseaux Sociaux": "Social Media",
    "Identité Visuelle": "Visual Identity",
    "Une idée à préciser ensemble": "An idea to shape together",
    "Une proposition claire et adaptée": "A clear, tailored proposal",
    "Vous ne trouvez pas le service recherché ?": "Can't find the service you need?",
    "Une proposition claire, adaptée à votre projet": "A clear proposal tailored to your project",
    "Voir ou en discuter": "View or discuss it",
    "Pack Réseaux Sociaux Starter — 80€": "Social Media Starter Pack — €80",
    "Pack Réseaux Sociaux Boost — 190€": "Social Media Boost Pack — €190",
    "Pack Identité Visuelle — 320€": "Visual Identity Pack — €320",
    "Pack Beauté & Bien-être — 140€": "Beauty & Wellness Pack — €140",
    "Pack Événement — 70€": "Event Pack — €70",
    "20 photos ou plus — 10€ / unité": "20 photos or more — €10 / unit",
    "Photo d'événement — Prix à discuter": "Event photography — Price to discuss",
    "Chargement de votre espace…": "Loading your space…",
    "Connectez-vous pour accéder à votre espace": "Sign in to access your space",
    "Vos photos favorites, vos téléchargements et vos commandes sont conservés dans votre espace MS Comm'. La galerie reste librement consultable sans compte.": "Your favourite photos, downloads and orders are kept in your MS Comm' space. The gallery remains freely accessible without an account.",
    "Se connecter ou créer un compte": "Sign in or create an account",
    "Adresse e-mail": "Email address",
    "L'adresse e-mail sert de clé à vos commandes et ne peut pas être modifiée ici. Écrivez-nous pour la changer.": "Your email address is the key to your orders and cannot be changed here. Contact us to update it.",
    "Créer dans L'atelier": "Create in The Atelier",
    "Préparez un tirage ou un objet photo à partir de cette image.": "Prepare a print or photo object from this image.",
    "Création enregistrée dans votre espace.": "Creation saved in your space.",
    "L'atelier MS Comm' vous aide à transformer une image de la galerie en projet de tirage ou d'objet photo. Préparez le rendu, puis nous validons ensemble le support, le prestataire et le prix avant toute commande.": "The MS Comm' Atelier helps you turn a gallery image into a print or photo-object project. Prepare the look, then we validate the product, provider and price together before any order.",
    "Choisissez un support, testez le cadrage et gardez une base claire pour notre échange.": "Choose a product, test the crop and keep a clear starting point for our discussion.",
    "Validation du projet": "Project validation",
    "Nous confirmons le support, le fournisseur et le prix avec vous avant toute commande.": "We confirm the product, provider and price with you before any order.",
    "Rendu et cadrage vérifiés": "Look and crop checked",
    "Coût de production et livraison confirmés": "Production and delivery cost confirmed",
    "Commande lancée après votre accord": "Order launched after your approval",
    "Choisissez une photo depuis la galerie pour commencer.": "Choose a photo from the gallery to begin.",
    "Choisir": "Choose",
    "Composer": "Compose",
    "Valider": "Approve",
    "Sélectionnez une photo de la galerie et le support qui correspond à votre idée.": "Select a gallery photo and the product that fits your idea.",
    "Testez le format, le cadrage et l'échelle. Enregistrez une proposition dans votre espace.": "Test the format, crop and scale. Save a proposal in your space.",
    "Nous vérifions le fournisseur, le délai et le prix, puis nous lançons seulement après votre accord.": "We check the provider, lead time and price, then launch only after your approval.",
    "Planning de production": "Production plan",
    "Supports photo": "Photo products",
    "Vous avez déjà un compte ?": "Already have an account?",
    "Espace créé. Bienvenue !": "Account created. Welcome!",
    "Vous êtes connecté.": "You are signed in.",
    "Se déconnecter": "Sign out",
    "Afficher le mot de passe": "Show password",
    "Masquer le mot de passe": "Hide password",
    "⚠️ Le serveur photo est momentanément indisponible. Réessayez dans quelques instants.": "⚠️ The photo server is temporarily unavailable. Please try again shortly.",
    "Erreur serveur.": "Server error.",
    "Erreur lors du paiement. Réessayez.": "Payment error. Please try again.",
    "Veuillez accepter les conditions de vente et la politique de confidentialité.": "Please accept the terms of sale and privacy policy.",
    "Retrouvez vos favoris, vos téléchargements et vos commandes.": "Find your favourites, downloads and orders.",
    "Se connecter": "Sign in",
    "Créer un compte": "Create an account",
    "Mot de passe": "Password",
    "Rester connecté pendant 30 jours": "Keep me signed in for 30 days",
    "Mot de passe oublié ?": "Forgot your password?",
    "Pas encore de compte ?": "Don't have an account yet?",
    "Super accompagnement !": "Great support!",
    "Navigation principale": "Main navigation",
    "Réglages de création": "Creation settings",
    "Aperçu de la création": "Creation preview",
    "Melody en événement sportif": "Melody at a sporting event",
    "La photo,": "The photo,",
    "hors écran.": "off-screen.",
    "Tirages, coques et calendriers pensés comme des pièces photo. Choisissez une image, choisissez un objet, puis vendez sans stock grâce à l'impression à la demande.": "Prints, phone cases and calendars designed as photo pieces. Choose an image, choose an object, then sell without stock through print-on-demand.",
    "Voir la collection": "View the collection",
    "Production à la demande · France & Europe": "Print-on-demand · France & Europe",
    "Une collection courte, avec de vraies marges.": "A focused collection with real margins.",
    "Prix publics conseillés pour lancer la gamme. Le fournisseur fabrique et expédie ; MS Comm' garde la direction artistique.": "Suggested retail prices to launch the range. The supplier manufactures and ships; MS Comm' keeps the art direction.",
    "Tarifs indicatifs · vérifiés le 13/09/2026": "Indicative prices · checked 13/09/2026",
    "À partir de": "From",
    "Giclée sur papier mat ou texturé, pour une image qui se garde.": "Giclée print on matte or textured paper, made to last.",
    "Préparer ce tirage": "Prepare this print",
    "Une pièce murale mate, avec option cadre pour monter en gamme.": "A matte wall piece, with an optional frame for a premium finish.",
    "Préparer ce poster": "Prepare this poster",
    "Coque de téléphone": "Phone case",
    "Préparer cette coque": "Prepare this case",
    "Douze images, une couverture, un objet cadeau qui revient toute l'année.": "Twelve images, one cover, a gift object that returns all year.",
    "Préparer ce calendrier": "Prepare this calendar",
    "Quel site choisir ?": "Which platform should you choose?",
    "Trois options sérieuses selon le produit, la zone de livraison et la marge recherchée.": "Three solid options depending on the product, delivery zone and target margin.",
    "Le meilleur pour les tirages photo": "Best for photo prints",
    "Le meilleur pour livrer localement": "Best for local delivery",
    "Le meilleur pour le catalogue merch": "Best for a merch catalogue",
    "Composer avant de vendre.": "Compose before you sell.",
    "Choisissez une photo, testez le support et sauvegardez l'idée dans votre profil.": "Choose a photo, test the product and save the idea to your profile.",
    "Édition": "Editor",
    "Échelle": "Scale",
    "Ma création MS Comm": "My MS Comm creation",
    "Mes créations": "My creations",
    "Vos essais restent dans ce navigateur et sont visibles depuis votre profil.": "Your drafts stay in this browser and are visible from your profile.",
    "Aucune création enregistrée pour l'instant. Commencez avec une photo de la galerie.": "No saved creation yet. Start with a photo from the gallery.",
    "Conditions générales de vente": "Terms of sale",
    "Politique de confidentialité": "Privacy policy",
    "Mentions légales": "Legal notice",
    "*Prix publics conseillés, hors TVA et frais de plateforme. Les frais réels varient selon pays, format, taxes et options ; le prix final doit être confirmé dans le catalogue fournisseur avant mise en vente.": "*Suggested retail prices, excluding VAT and platform fees. Actual fees vary by country, format, taxes and options; the final price must be confirmed in the supplier catalogue before listing.",
    "dès 3 €": "from €3",
    "dès £9,50": "from £9.50",
    "dès £6,95": "from £6.95",
    "dès 5,79 $": "from $5.79",
    "dès 7,29 $": "from $7.29",
    "Expédition": "Shipping",
    ". Une réclamation peut être adressée à la CNIL.": ". You may also lodge a complaint with the CNIL.",
    "À compléter avant activation commerciale.": "To be completed before commercial launch.",
    "Informations obligatoires à renseigner avant mise en ligne commerciale.": "Mandatory information to complete before commercial launch.",
    "Données collectées": "Data collected",
    "Finalités et durée": "Purposes and retention",
    "Vos droits": "Your rights",
    "Cookies": "Cookies",
    "Hébergement": "Hosting",
    "MS Comm' logo": "MS Comm' logo",
    "MS": "MS"
  };

  /* -----------------------------------------------------------------------
   *  Flag SVG icons (inline so the switcher works offline).
   *  22×14 aspect (simple rectangles). `viewBox 0 0 3 2` keeps it tidy.
   * --------------------------------------------------------------------- */
  const FLAGS = {
    fr:
      '<svg viewBox="0 0 3 2" width="22" height="14" aria-hidden="true">' +
        '<rect width="1" height="2" fill="#0055a4"/>' +
        '<rect x="1" width="1" height="2" fill="#fff"/>' +
        '<rect x="2" width="1" height="2" fill="#ef4135"/>' +
      '</svg>',
    en:
      '<svg viewBox="0 0 60 30" width="22" height="14" aria-hidden="true">' +
        '<clipPath id="lang-uk-clip"><rect width="60" height="30"/></clipPath>' +
        '<rect width="60" height="30" fill="#012169"/>' +
        '<g clip-path="url(#lang-uk-clip)">' +
          '<path d="M0,0 60,30 M60,0 0,30" stroke="#fff" stroke-width="6"/>' +
          '<path d="M0,0 60,30 M60,0 0,30" stroke="#C8102E" stroke-width="4"/>' +
          '<path d="M30,0 V30 M0,15 H60" stroke="#fff" stroke-width="10"/>' +
          '<path d="M30,0 V30 M0,15 H60" stroke="#C8102E" stroke-width="6"/>' +
        '</g>' +
      '</svg>'
  };

  /* -----------------------------------------------------------------------
   *  State
   * --------------------------------------------------------------------- */
  /* Pre-normalised dictionary (whitespace collapsed to single spaces) so the
     DOM-walker doesn't have to care about HTML indentation / line breaks. */
  const normWS = (s) => s.replace(/\s+/g, ' ').trim();
  const DICT_NORM = Object.create(null);
  for (const k in DICT) DICT_NORM[normWS(k)] = DICT[k];

  /* FR overrides: admin-editable display text for French visitors.
     Populated by _loadTranslationsJson from _fr_overrides section. */
  const FR_OVERRIDES      = Object.create(null);
  const FR_OVERRIDES_NORM = Object.create(null);

  function lookup(original) {
    const trimmed = original.trim();
    if (DICT[trimmed] !== undefined) return DICT[trimmed];
    const normalised = normWS(original);
    if (DICT_NORM[normalised] !== undefined) return DICT_NORM[normalised];
    return undefined;
  }

  const nodeOriginals   = new WeakMap(); /* Text-node → original FR value */
  const attrOriginals   = new WeakMap(); /* Element  → { attrName: origValue } */
  const semanticOriginals = new WeakMap(); /* data-i18n element → original FR content */
  /* Last value we wrote to a given attribute — lets the observer tell our
     own writes apart from external updates (e.g. main.js flipping the
     menuBtn aria-label between "Menu" and "Fermer"). */
  const selfSetAttrs    = new WeakMap(); /* Element  → { attrName: lastValueWeSet } */
  const ATTRS_TO_TRANSLATE = ['placeholder', 'aria-label', 'alt', 'title'];
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'svg']);
  let currentLang = 'fr';
  let originalDocTitle = null;
  let originalMetaDesc = null;
  let switchTarget = null; /* DOM element whose UI we update on lang change */
  let _translating = false; /* true while setLang is mutating the DOM */

  function detectInitialLang() {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === 'fr' || stored === 'en') return stored;
    } catch (_) { /* localStorage may be blocked */ }
    /* GitHub Pages cannot reliably geolocate an IP without a third-party
       request. Browser locale is the privacy-safe country/language signal:
       any French locale (FR, BE, CA, CH, ...) stays French; all others use
       English by default. A manual FR/EN choice above always wins. */
    const nav = (Array.isArray(navigator.languages) && navigator.languages[0])
      || navigator.language || navigator.userLanguage || 'en';
    return /^fr(?:[-_]|$)/i.test(String(nav)) ? 'fr' : 'en';
  }

  /* -----------------------------------------------------------------------
   *  DOM walking + translation
   * --------------------------------------------------------------------- */
  function shouldSkip(node) {
    /* `node` is a text node; check its parent chain for excluded tags. */
    let p = node.parentNode;
    while (p && p.nodeType === 1) {
      if (SKIP_TAGS.has(p.tagName)) return true;
      /* SVG elements have tagName like 'svg' (lowercase in HTML but
         uppercase when HTML element). We uppercase-compare above; also
         handle namespaced SVG text by checking namespace. */
      if (p.namespaceURI && p.namespaceURI.indexOf('svg') !== -1) return true;
      /* Semantic translation owns this subtree; do not let the legacy text
         walker overwrite it after a language switch. */
      if (p.hasAttribute && (p.hasAttribute('data-i18n') || p.hasAttribute('data-i18n-placeholder') || p.hasAttribute('data-i18n-aria'))) return true;
      p = p.parentNode;
    }
    return false;
  }

  function translateTextNode(node, lang) {
    if (shouldSkip(node)) return;
    if (!nodeOriginals.has(node)) nodeOriginals.set(node, node.nodeValue);
    const orig = nodeOriginals.get(node);
    const trimmed = orig.trim();
    if (!trimmed) return;
    if (lang === 'fr') {
      if (node.nodeValue !== orig) node.nodeValue = orig;
      return;
    }
    const translation = lookup(orig);
    let target;
    if (translation !== undefined) {
      const leadMatch  = orig.match(/^\s*/);
      const trailMatch = orig.match(/\s*$/);
      const lead  = leadMatch  ? leadMatch[0]  : '';
      const trail = trailMatch ? trailMatch[0] : '';
      target = lead + translation + trail;
    } else {
      /* No translation available → keep the French original. */
      target = orig;
    }
    /* Skip the assignment when the DOM already holds the desired string.
       Avoids firing redundant MutationObserver characterData records
       (which would otherwise re-enter this function in a tight loop). */
    if (node.nodeValue !== target) node.nodeValue = target;
  }

  function translateAttributes(el, lang) {
    if (!el || el.nodeType !== 1) return;
    if (SKIP_TAGS.has(el.tagName)) return;
    let store = attrOriginals.get(el);
    for (const attr of ATTRS_TO_TRANSLATE) {
      if (!el.hasAttribute(attr)) continue;
      if (!store) { store = {}; attrOriginals.set(el, store); }
      if (!(attr in store)) store[attr] = el.getAttribute(attr);
      const orig = store[attr];
      const trimmed = (orig || '').trim();
      if (!trimmed) continue;
      if (lang === 'fr') {
        if (el.getAttribute(attr) !== orig) el.setAttribute(attr, orig);
        continue;
      }
      const translation = lookup(orig);
      let target;
      if (translation !== undefined) {
        const leadMatch  = orig.match(/^\s*/);
        const trailMatch = orig.match(/\s*$/);
        target = (leadMatch ? leadMatch[0] : '') + translation + (trailMatch ? trailMatch[0] : '');
      } else {
        target = orig;
      }
      if (el.getAttribute(attr) !== target) {
        let self = selfSetAttrs.get(el);
        if (!self) { self = {}; selfSetAttrs.set(el, self); }
        self[attr] = target;
        el.setAttribute(attr, target);
      }
    }
  }

  function walkAndTranslate(root, lang) {
    if (!root) return;
    if (root.nodeType === 3) { /* text node */
      translateTextNode(root, lang);
      return;
    }
    if (root.nodeType !== 1) return;
    if (SKIP_TAGS.has(root.tagName)) return;
    translateAttributes(root, lang);
    /* Use a TreeWalker for speed on large trees. */
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        if (n.nodeType === 1 && SKIP_TAGS.has(n.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n = walker.nextNode();
    while (n) {
      if (n.nodeType === 3) translateTextNode(n, lang);
      else if (n.nodeType === 1) translateAttributes(n, lang);
      n = walker.nextNode();
    }
  }

  /* -----------------------------------------------------------------------
   *  Apply FR overrides to a single text node (helper).
   * --------------------------------------------------------------------- */
  function applyFrOverrideToNode(n) {
    if (!nodeOriginals.has(n)) nodeOriginals.set(n, n.nodeValue);
    const orig    = nodeOriginals.get(n);
    const trimmed = orig.trim();
    if (!trimmed) return;
    const override = FR_OVERRIDES[trimmed] !== undefined
      ? FR_OVERRIDES[trimmed]
      : FR_OVERRIDES_NORM[normWS(orig)];
    if (override === undefined) return;
    const lead  = orig.match(/^\s*/)[0];
    const trail = orig.match(/\s*$/)[0];
    const target = lead + override + trail;
    if (n.nodeValue !== target) n.nodeValue = target;
  }

  /* Walk a subtree and apply admin-defined FR overrides (even in FR mode). */
  function applyFrOverrides(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      if (!shouldSkip(root)) applyFrOverrideToNode(root);
      return;
    }
    if (root.nodeType !== 1) return;
    if (SKIP_TAGS.has(root.tagName)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        let p = n.parentNode;
        while (p && p.nodeType === 1) {
          if (SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          if (p.namespaceURI && p.namespaceURI.indexOf('svg') !== -1) return NodeFilter.FILTER_REJECT;
          p = p.parentNode;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let n = walker.nextNode();
    let matched = 0;
    while (n) {
      const before = n.nodeValue;
      applyFrOverrideToNode(n);
      if (n.nodeValue !== before) matched++;
      n = walker.nextNode();
    }
    if (root === document.body) {
      if (matched === 0 && Object.keys(FR_OVERRIDES).length > 0)
        console.warn('[i18n] applyFrOverrides: 0 nœuds modifiés sur', Object.keys(FR_OVERRIDES).length, 'overrides — les clés ne correspondent peut-être pas au HTML');
      else if (matched > 0)
        console.log('[i18n] applyFrOverrides: ' + matched + ' nœud(s) modifié(s)');
    }
  }

  /* -----------------------------------------------------------------------
   *  Document-level bits: <title>, meta description, html lang
   * --------------------------------------------------------------------- */
  function translateDocumentChrome(lang) {
    if (originalDocTitle === null) originalDocTitle = document.title;
    if (lang === 'en') {
      const t = lookup(originalDocTitle);
      document.title = (t !== undefined) ? t : originalDocTitle;
    } else {
      document.title = originalDocTitle;
    }

    const meta = document.querySelector('meta[name="description"]');
    if (meta) {
      if (originalMetaDesc === null) originalMetaDesc = meta.getAttribute('content') || '';
      if (lang === 'en') {
        const t = lookup(originalMetaDesc);
        meta.setAttribute('content', (t !== undefined) ? t : originalMetaDesc);
      } else {
        meta.setAttribute('content', originalMetaDesc);
      }
    }

    document.documentElement.setAttribute('lang', lang);
  }

  /* -----------------------------------------------------------------------
   *  Language switcher UI — injected into the topbar.
   *
   *  Design: two pills "FR · EN" side by side. The active language is
   *  highlighted in gold, the inactive one is dimmed. Clicking an inactive
   *  pill switches to that language. Clicking the active one is a no-op.
   * --------------------------------------------------------------------- */
  function buildSwitcher() {
    if (document.getElementById('lang-switch')) return;
    const wrap = document.createElement('div');
    wrap.id = 'lang-switch';
    wrap.className = 'lang-switch';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Language');
    wrap.innerHTML = [
      '<button type="button" class="lang-opt" data-lang="fr" aria-label="Français">FR</button>',
      '<span class="lang-sep" aria-hidden="true">·</span>',
      '<button type="button" class="lang-opt" data-lang="en" aria-label="English">EN</button>'
    ].join('');
    wrap.addEventListener('click', (e) => {
      const target = e.target.closest('[data-lang]');
      if (!target) return;
      const lang = target.getAttribute('data-lang');
      if (lang && lang !== currentLang) setLang(lang);
    });

    switchTarget = wrap;
    positionSwitcher();

    /* Re-position on resize because the desktop/mobile layouts differ. */
    let _rz;
    window.addEventListener('resize', () => {
      clearTimeout(_rz);
      _rz = setTimeout(positionSwitcher, 120);
    });
  }

  /* The switcher sits INSIDE the topbar row, immediately before the account
     control ("Mon espace"), at every screen size.

     It used to be a direct child of `.topbar` (the outer <header>) and was
     absolutely positioned against the viewport's right edge above 961px.
     Below that breakpoint the absolute rule stopped applying and the
     element fell back into normal flow: as the last child of a block-level
     <header>, it landed on a SECOND line, flush left under the logo, and
     overflowed the bar. Keeping it in the flex row removes that failure
     mode entirely — one position, all widths.

     Order in the row: quote CTA, then FR/EN, then the account (account.js
     mounts the control right after the CTA). Language is a setting, so it
     reads before the personal space rather than after it. */
  function positionSwitcher() {
    if (!switchTarget) return;
    const inner = document.querySelector('.topbar-inner');
    if (!inner) { document.body.appendChild(switchTarget); return; }

    /* account.js may mount `#acct-control` after us, hence the re-position
       on resize and the anchor lookup on every call. */
    const anchor = inner.querySelector('#acct-control')
                || inner.querySelector('.acct-control')
                || document.getElementById('menuBtn');

    if (anchor && anchor.parentNode) {
      if (switchTarget.nextElementSibling !== anchor) {
        anchor.parentNode.insertBefore(switchTarget, anchor);
      }
      return;
    }
    /* No account control on this page: sit right after the quote CTA. */
    const cta = inner.querySelector('.nav-cta');
    if (cta && cta.parentNode) {
      if (cta.nextElementSibling !== switchTarget) {
        cta.parentNode.insertBefore(switchTarget, cta.nextSibling);
      }
      return;
    }
    if (switchTarget.parentNode !== inner) inner.appendChild(switchTarget);
  }

  /* account.js mounts `#acct-control` after this script has already run, so
     the anchor does not exist on the first pass. It calls this hook once
     mounted; without it the switcher would stay after the account control
     until the next resize. */
  window.msPositionLangSwitch = positionSwitcher;

  function updateSwitcherUI() {
    if (!switchTarget) return;
    switchTarget.querySelectorAll('.lang-opt').forEach((btn) => {
      const active = btn.getAttribute('data-lang') === currentLang;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  /* -----------------------------------------------------------------------
   *  Apply data-i18n / data-i18n-placeholder / data-i18n-aria attributes.
   *  This is the primary translation system for statically tagged elements.
   *  walkAndTranslate handles dynamic/legacy content; shouldSkip() prevents
   *  it from overwriting what we set here.
   * --------------------------------------------------------------------- */
  function applyDataI18n(root, lang) {
    if (!root) return;
    const els = [];
    if (root.nodeType === 1 && root.hasAttribute) {
      if (root.hasAttribute('data-i18n') || root.hasAttribute('data-i18n-placeholder') || root.hasAttribute('data-i18n-aria')) {
        els.push(root);
      }
      if (root.querySelectorAll) {
        root.querySelectorAll('[data-i18n],[data-i18n-placeholder],[data-i18n-aria]').forEach(el => els.push(el));
      }
    }
    els.forEach(el => {
      const key = el.getAttribute('data-i18n');
      if (key) {
        const entry = _i18nData[key];
        const original = semanticOriginals.has(el) ? semanticOriginals.get(el).text : el.textContent;
        if (!semanticOriginals.has(el)) semanticOriginals.set(el, { text: original });
        const text = entry
          ? (entry[lang] !== undefined ? entry[lang] : entry.fr)
          : (lang === 'fr' ? original : lookup(original));
        if (text !== undefined && text !== null && el.textContent !== text) el.textContent = text;
      }
      const pKey = el.getAttribute('data-i18n-placeholder');
      if (pKey) {
        const entry = _i18nData[pKey];
        const store = semanticOriginals.get(el) || {};
        if (!('placeholder' in store)) store.placeholder = el.getAttribute('placeholder') || '';
        semanticOriginals.set(el, store);
        const text = entry ? (entry[lang] !== undefined ? entry[lang] : entry.fr)
          : (lang === 'fr' ? store.placeholder : lookup(store.placeholder));
        if (text !== undefined && text !== null) el.setAttribute('placeholder', text);
      }
      const aKey = el.getAttribute('data-i18n-aria');
      if (aKey) {
        const entry = _i18nData[aKey];
        const store = semanticOriginals.get(el) || {};
        if (!('aria' in store)) store.aria = el.getAttribute('aria-label') || '';
        semanticOriginals.set(el, store);
        const text = entry ? (entry[lang] !== undefined ? entry[lang] : entry.fr)
          : (lang === 'fr' ? store.aria : lookup(store.aria));
        if (text !== undefined && text !== null) el.setAttribute('aria-label', text);
      }
    });
  }

  /* -----------------------------------------------------------------------
   *  Public entry point
   * --------------------------------------------------------------------- */
  function setLang(lang) {
    const previousLang = currentLang;
    currentLang = (lang === 'en') ? 'en' : 'fr';
    try { localStorage.setItem(STORAGE_KEY, currentLang); } catch (_) {}
    if (previousLang && previousLang !== currentLang && window.MSTrack) window.MSTrack.event('lang_change', { lang: currentLang, from: previousLang });
    /* Suspend the MutationObserver while we translate the DOM: otherwise
       each nodeValue assignment below would trigger a characterData record
       that we'd re-process on the next microtask, producing a visible
       flicker and — worse — a runaway feedback loop on some browsers. */
    _translating = true;
    try {
      translateDocumentChrome(currentLang);
      if (document.body) {
        applyDataI18n(document.body, currentLang);
        walkAndTranslate(document.body, currentLang);
        /* Apply admin-defined FR overrides — only in FR mode */
        if (currentLang === 'fr' && Object.keys(FR_OVERRIDES).length > 0) applyFrOverrides(document.body);
      }
    } finally {
      _translating = false;
    }
    updateSwitcherUI();
  }

  /* -----------------------------------------------------------------------
   *  MutationObserver: re-translate dynamically injected content.
   * --------------------------------------------------------------------- */
  function setupObserver() {
    if (!('MutationObserver' in window) || !document.body) return;
    const obs = new MutationObserver((mutations) => {
      /* While `setLang` is mutating the DOM on purpose, ignore the records
         it generates — we're already translating everything synchronously. */
      if (_translating) return;
      const hasFrOverrides = Object.keys(FR_OVERRIDES).length > 0;
      const hasI18nData = Object.keys(_i18nData).length > 0;
      if (currentLang === 'fr' && !hasFrOverrides && !hasI18nData) return;
      for (const m of mutations) {
        if (m.type === 'childList') {
          m.addedNodes.forEach((n) => {
            if (hasI18nData) applyDataI18n(n, currentLang);
            if (currentLang !== 'fr') walkAndTranslate(n, currentLang);
            else if (hasFrOverrides) applyFrOverrides(n);
          });
        } else if (m.type === 'characterData') {
          if (currentLang !== 'fr') translateTextNode(m.target, currentLang);
        } else if (m.type === 'attributes' && m.target && ATTRS_TO_TRANSLATE.indexOf(m.attributeName) !== -1) {
          const el = m.target;
          const attr = m.attributeName;
          const currentVal = el.getAttribute(attr);
          const self = selfSetAttrs.get(el);
          /* Ignore the mutation we triggered ourselves. */
          if (self && self[attr] === currentVal) continue;
          /* External update → treat this as the fresh French original so
             switching back to FR will restore it faithfully. */
          let store = attrOriginals.get(el);
          if (!store) { store = {}; attrOriginals.set(el, store); }
          store[attr] = currentVal == null ? '' : currentVal;
          translateAttributes(el, currentLang);
        }
      }
    });
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS_TO_TRANSLATE
    });
  }

  /* -----------------------------------------------------------------------
   *  Boot
   * --------------------------------------------------------------------- */
  function boot() {
    currentLang = detectInitialLang();
    buildSwitcher();
    setupObserver();
    setLang(currentLang);
    /* Charger le JSON des traductions (éditables via admin) en arrière-plan.
       Si la langue est EN, setLang est rappelé après le chargement pour
       appliquer les éventuelles corrections. */
    _loadTranslationsJson();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  /* Expose a debugging API for the browser console.
     Useful when admin edits don't seem to apply — open DevTools and inspect:
       MSCommI18n.dict          → all FR→EN entries currently in memory
       MSCommI18n.frOverrides   → admin-defined FR text overrides
       MSCommI18n.i18nData      → semantic keys (data-i18n attributes)
       MSCommI18n.reload()      → force re-fetch + re-translate, no page reload
       MSCommI18n.find('Accueil') → check if/how a string is translated   */
  window.MSCommI18n = {
    setLang,
    getLang: () => currentLang,
    dict: DICT,
    frOverrides: FR_OVERRIDES,
    i18nData: _i18nData,
    isJsonLoaded: () => _jsonLoaded,
    reload: async () => {
      await _loadTranslationsJson();
      console.info('[i18n] reloaded: dict=' + Object.keys(DICT).length
        + ' frOverrides=' + Object.keys(FR_OVERRIDES).length
        + ' i18nData=' + Object.keys(_i18nData).length);
    },
    find: (text) => ({
      lang:        currentLang,
      inDICT:      DICT[text],
      inOverrides: FR_OVERRIDES[text],
      inI18n:      _i18nData[text]
    })
  };
})();
