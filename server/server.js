/**
 * WAXTAAN : serveur de chat anonyme et éphémère
 * ------------------------------------------------------------
 * - Ce serveur est hébergé sur Render. La page (HTML) est
 *   hébergée à part sur Vercel et s'y connecte via Socket.io.
 * - Tout vit en mémoire vive (RAM) : aucune base de données,
 *   aucun historique, aucun journal de messages.
 * - Matchmaking par salon : "all" | "senegal" | "diaspora".
 * - Anti-flood, échappement HTML, limite de taille.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

/* ------------------------------------------------------------
 * 0. Chargement minimal du fichier .env (sans dépendance externe)
 * ---------------------------------------------------------- */
function chargerEnv() {
  try {
    const fichier = path.join(__dirname, '.env');
    if (!fs.existsSync(fichier)) return;
    fs.readFileSync(fichier, 'utf8')
      .split(/\r?\n/)
      .forEach((ligne) => {
        const m = ligne.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (m && !(m[1] in process.env)) {
          process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
        }
      });
  } catch (err) {
    console.warn('[waxtaan] Lecture du .env impossible :', err.message);
  }
}
chargerEnv();

/* ------------------------------------------------------------
 * 1. Configuration
 * ---------------------------------------------------------- */
const PORT = parseInt(process.env.PORT, 10) || 3000;
const ENABLE_GEO_FILTER = String(process.env.ENABLE_GEO_FILTER || 'false').toLowerCase() === 'true';

// Origines autorisées (la page hébergée sur Vercel), séparées par des virgules,
// des espaces ou des points-virgules. Le joker * est accepté pour UN sous-domaine
// (ex. https://*.vercel.app pour les prévisualisations Vercel).
/** Nettoie une origine : retire guillemets, espaces, chemin, slash final, majuscules. */
function normaliserOrigine(brut) {
  let o = String(brut || '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!o) return '';
  const m = o.match(/^(https?:\/\/[^\/?#\s]+)/i);
  if (m) {
    o = m[1];                                              // on garde schéma + hôte (+ port)
  } else if (/^[a-z0-9*.-]+(:\d+)?$/i.test(o)) {
    o = 'https://' + o;                                    // "waxtaan.vercel.app" sans schéma
  }
  return o.toLowerCase();
}

const ORIGINES_AUTORISEES = String(process.env.CLIENT_ORIGIN || '')
  .split(/[\s,;]+/)
  .map(normaliserOrigine)
  .filter(Boolean);

const SALONS_VALIDES = ['all', 'senegal', 'diaspora'];
const MAX_MESSAGE = 500;            // caractères par message
const FLOOD_MAX = 5;                // messages max…
const FLOOD_FENETRE_MS = 3000;      // …par fenêtre de 3 secondes
const FIND_MATCH_MIN_MS = 400;      // anti-spam du bouton "Suivant"
const REPORT_MIN_MS = 5000;         // anti-spam des signalements

// Sujets brise-glace (choisis côté serveur pour que les deux voient le même)
const BRISE_GLACE = [
  'Débat : Thiéboudienne rouge ou blanc ?',
  'Team Car Rapide ou BRT/TER ?',
  'Meilleur spot de dibi à Dakar ?',
  'Ataya : 1er verre amer ou 3e verre sucré ?',
  'Ngor, Yoff ou Saly ?',
  'Yassa poulet ou mafé : tu choisis quoi ?',
  'Thiakry ou lakh : le vrai dessert du dimanche ?',
  'Le meilleur match des Lions de la Teranga selon toi ?',
  'Bissap, bouye ou gingembre : ta boisson fétiche ?',
  'Corniche de Dakar au coucher du soleil ou Lac Rose ?',
  'Le mbalax, c\'est pour toujours : ton artiste préféré ?',
  'Tabaski : mouton du village ou mouton du marché ?'
];

/* ------------------------------------------------------------
 * 2. Serveur Express + Socket.io
 * ---------------------------------------------------------- */
const originesRefuseesVues = new Set();

/** Vérifie si l'origine de la page (Vercel) est autorisée à parler à ce serveur. */
function origineAutorisee(origine) {
  // Pas d'en-tête Origin (curl, sondes de santé…) : on laisse passer
  if (!origine) return true;
  const propre = normaliserOrigine(origine);

  // Développement local : tout localhost / 127.0.0.1, quel que soit le port
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(propre)) return true;

  const ok = ORIGINES_AUTORISEES.some((modele) => {
    if (!modele.includes('*')) return modele === propre;
    const regex = new RegExp(
      '^' + modele.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+') + '$'
    );
    return regex.test(propre);
  });

  // Un refus de handshake WebSocket apparaît côté navigateur comme une erreur 400 :
  // on l'écrit dans les journaux Render (une seule fois par origine) pour le diagnostiquer.
  if (!ok && !originesRefuseesVues.has(propre)) {
    originesRefuseesVues.add(propre);
    console.warn(`[waxtaan] Origine REFUSÉE : ${propre} → ajoute-la à CLIENT_ORIGIN sur Render.`);
  }
  return ok;
}

const corsOptions = {
  origin: (origine, callback) => callback(null, origineAutorisee(origine)),
  methods: ['GET', 'POST']
};

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const io = new Server(server, {
  cors: corsOptions,
  // Polling d'abord, puis montée en WebSocket : c'est ce que Render attend.
  transports: ['polling', 'websocket'],
  allowUpgrades: true,
  allowEIO3: true,            // accepte aussi les anciens clients Socket.io (protocole v3)
  connectTimeout: 45000,      // laisse le temps au premier échange après un réveil
  // Le CORS ne protège pas le WebSocket : on vérifie aussi l'origine à la main.
  allowRequest: (req, callback) => {
    callback(null, origineAutorisee(req.headers.origin));
  },
  maxHttpBufferSize: 4 * 1024, // 4 Ko max par paquet : suffisant pour 500 caractères
  pingInterval: 15000,
  pingTimeout: 20000
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Plus de fichiers statiques ici : la page est servie par Vercel.
app.get('/', (req, res) => res.type('text').send('Waxtaan : serveur Socket.io en ligne.'));
app.get('/health', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json({ ok: true, enLigne: users.size });
});

/* ------------------------------------------------------------
 * 3. État en mémoire vive
 * ---------------------------------------------------------- */
/**
 * users : Map<socketId, {
 *   id, socket, pays, salon, partner,
 *   horodatages: number[], dernierFind, dernierReport, signalements
 * }>
 */
const users = new Map();
/** File d'attente : tableau d'identifiants de sockets, par ordre d'arrivée. */
let file = [];

/* ------------------------------------------------------------
 * 4. Utilitaires
 * ---------------------------------------------------------- */
/** Échappement HTML strict (côté serveur). */
function echapperHtml(texte) {
  return String(texte)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Retire les caractères de contrôle (sauf retour à la ligne) et normalise. */
function nettoyerTexte(brut) {
  return String(brut)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Diffuse le nombre d'utilisateurs connectés. */
function diffuserCompteur() {
  io.emit('online_count', users.size);
}

/** Deux salons sont compatibles si l'un des deux est "all", ou s'ils sont identiques. */
function salonsCompatibles(a, b) {
  return a === 'all' || b === 'all' || a === b;
}

/** Salon effectif d'un match : le plus précis des deux. */
function salonEffectif(a, b) {
  if (a === 'all') return b;
  return a;
}

/* --- Détection du pays (affiché au partenaire : drapeau + nom, jamais l'adresse IP) --- */
let geoip = null;
try {
  geoip = require('geoip-country'); // base de pays embarquée : aucun appel externe, l'IP n'est pas conservée
} catch (err) {
  console.warn('[waxtaan] geoip-country absent : le pays viendra uniquement de cf-ipcountry.');
}

/** Adresse IP du visiteur (derrière le proxy de Render / Cloudflare). */
function ipDuClient(socket) {
  const h = socket.handshake.headers;
  const brut = h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || socket.handshake.address || '';
  return String(brut).trim().replace(/^::ffff:/, '');
}

/** Code pays à 2 lettres (ex. "SN"), ou chaîne vide si inconnu. */
function detecterPays(socket) {
  const cf = String(socket.handshake.headers['cf-ipcountry'] || '').toUpperCase();
  if (/^[A-Z]{2}$/.test(cf) && cf !== 'XX' && cf !== 'T1') return cf;
  if (geoip) {
    try {
      const r = geoip.lookup(ipDuClient(socket));
      if (r && /^[A-Z]{2}$/.test(r.country)) return r.country;
    } catch (err) { /* IP illisible : pays inconnu */ }
  }
  return '';
}

/** Filtre géographique optionnel (activé par ENABLE_GEO_FILTER=true). */
function geoAutorise(user, salon) {
  if (!ENABLE_GEO_FILTER) return true;
  const pays = user.pays;
  if (!pays || pays === 'XX' || pays === 'T1') return true; // inconnu : on laisse passer
  if (salon === 'senegal') return pays === 'SN';
  if (salon === 'diaspora') return pays !== 'SN';
  return true;
}

function retirerDeLaFile(id) {
  file = file.filter((x) => x !== id);
}

/** Casse la relation entre un utilisateur et son partenaire actuel. */
function quitterPartenaire(user, prevenir) {
  if (!user.partner) return;
  const autre = users.get(user.partner);
  user.partner = null;
  if (autre) {
    autre.partner = null;
    if (prevenir) autre.socket.emit('partner_left');
  }
}

/** Associe deux utilisateurs et leur envoie le même sujet brise-glace. */
function associer(a, b) {
  a.partner = b.id;
  b.partner = a.id;
  const salon = salonEffectif(a.salon, b.salon);
  const sujet = BRISE_GLACE[Math.floor(Math.random() * BRISE_GLACE.length)];
  a.socket.emit('matched', { room: salon, icebreaker: sujet, partnerCountry: b.pays });
  b.socket.emit('matched', { room: salon, icebreaker: sujet, partnerCountry: a.pays });
}

/** Parcourt la file et forme toutes les paires possibles (même avec la personne qu'on vient de quitter). */
function traiterFile() {
  file = file.filter((id) => users.has(id)); // purge des fantômes
  for (let i = 0; i < file.length; i++) {
    const a = users.get(file[i]);
    for (let j = i + 1; j < file.length; j++) {
      const b = users.get(file[j]);
      if (a && b && salonsCompatibles(a.salon, b.salon)) {
        file.splice(j, 1);
        file.splice(i, 1);
        associer(a, b);
        i = -1; // on repart du début de la file
        break;
      }
    }
  }
}

/* ------------------------------------------------------------
 * 5. Gestion des connexions
 * ---------------------------------------------------------- */
io.on('connection', (socket) => {
  const pays = detecterPays(socket);
  const user = {
    id: socket.id,
    socket,
    pays,
    salon: 'all',
    partner: null,
    horodatages: [],
    dernierFind: 0,
    dernierReport: 0,
    signalements: 0
  };
  users.set(socket.id, user);
  diffuserCompteur();

  /* --- Recherche d'un partenaire --- */
  socket.on('find_match', (donnees) => {
    const maintenant = Date.now();
    if (maintenant - user.dernierFind < FIND_MATCH_MIN_MS) return;
    user.dernierFind = maintenant;

    const salonDemande = donnees && typeof donnees.room === 'string' ? donnees.room : 'all';
    const salon = SALONS_VALIDES.includes(salonDemande) ? salonDemande : 'all';

    // Si on était en discussion, on la coupe proprement
    quitterPartenaire(user, true);
    retirerDeLaFile(user.id);

    if (!geoAutorise(user, salon)) {
      socket.emit('geo_denied', {
        message: salon === 'senegal'
          ? 'Le salon Sénégal est réservé aux connexions depuis le Sénégal.'
          : 'Le salon Diaspora est réservé aux connexions depuis l\'étranger.'
      });
      return;
    }

    user.salon = salon;
    file.push(user.id);
    socket.emit('searching');
    traiterFile();
  });

  /* --- Annulation / retour à l'accueil --- */
  socket.on('leave_chat', () => {
    retirerDeLaFile(user.id);
    quitterPartenaire(user, true);
  });
  socket.on('cancel_search', () => {
    retirerDeLaFile(user.id);
  });

  /* --- Envoi d'un message --- */
  socket.on('message', (donnees) => {
    if (!user.partner) return;
    const partenaire = users.get(user.partner);
    if (!partenaire) return;

    // Anti-flood : 5 messages max par fenêtre de 3 secondes
    const maintenant = Date.now();
    user.horodatages = user.horodatages.filter((t) => maintenant - t < FLOOD_FENETRE_MS);
    if (user.horodatages.length >= FLOOD_MAX) {
      socket.emit('flood_warning', { message: 'Doucement ! Tu écris trop vite.' });
      return;
    }

    const brut = typeof donnees === 'string' ? donnees : donnees && donnees.text;
    if (typeof brut !== 'string') return;
    const propre = nettoyerTexte(brut).slice(0, MAX_MESSAGE);
    if (!propre) return;

    user.horodatages.push(maintenant);
    partenaire.socket.emit('message', { text: echapperHtml(propre) });
  });

  /* --- Indicateur de frappe --- */
  socket.on('typing', (estEnTrainDEcrire) => {
    if (!user.partner) return;
    const partenaire = users.get(user.partner);
    if (partenaire) partenaire.socket.emit('typing', Boolean(estEnTrainDEcrire));
  });

  /* --- Signalement (aucun contenu conservé, simple compteur en RAM) --- */
  socket.on('report', () => {
    const maintenant = Date.now();
    if (!user.partner || maintenant - user.dernierReport < REPORT_MIN_MS) return;
    user.dernierReport = maintenant;
    const partenaire = users.get(user.partner);
    if (partenaire) {
      partenaire.signalements += 1;
      console.log(`[waxtaan] Signalement reçu (total sur cette session : ${partenaire.signalements})`);
    }
    socket.emit('report_ack');
  });

  /* --- Déconnexion --- */
  socket.on('disconnect', () => {
    retirerDeLaFile(user.id);
    quitterPartenaire(user, true);
    users.delete(user.id);
    diffuserCompteur();
  });
});

/* ------------------------------------------------------------
 * 6. Tâche périodique : retente le matchmaking par sécurité.
 * ---------------------------------------------------------- */
setInterval(traiterFile, 2000);

/* ------------------------------------------------------------
 * 7. Démarrage
 * ---------------------------------------------------------- */
server.listen(PORT, () => {
  console.log(`Waxtaan est lancé sur http://localhost:${PORT}`);
  console.log(`Filtre géographique : ${ENABLE_GEO_FILTER ? 'ACTIVÉ' : 'désactivé'}`);
  console.log(`Origines autorisées : ${ORIGINES_AUTORISEES.length ? ORIGINES_AUTORISEES.join(', ') : '(aucune, localhost uniquement)'}`);
});
