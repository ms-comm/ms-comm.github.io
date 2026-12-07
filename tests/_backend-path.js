/* Localise le dossier du serveur (repo prive separe) pour les tests.
   Ordre : $MSCOMM_BACKEND_DIR, ../../backend (checkout cote a cote),
   puis l'ancien ../photo-server. */
const fs = require('fs');
const path = require('path');

const candidates = [
  process.env.MSCOMM_BACKEND_DIR,
  path.join(__dirname, '..', '..', 'backend'),
  path.join(__dirname, '..', 'photo-server')
].filter(Boolean);

const BACKEND_DIR = candidates.find(dir => fs.existsSync(path.join(dir, 'services'))) || candidates[candidates.length - 1];

module.exports = { BACKEND_DIR, backend: rel => path.join(BACKEND_DIR, rel) };
