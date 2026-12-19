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
const crypto = require('crypto');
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

process.on('uncaughtException', (err) => console.error('[waxtaan] Exception non gérée :', err));
process.on('unhandledRejection', (err) => console.error('[waxtaan] Promesse rejetée :', err));
const GRACE_MS = 45000;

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
const BAN_MS = 2 * 60 * 60 * 1000; // bannissement après 3 signalements distincts
const MAX_BLOCAGES = 3;             // messages refusés avant déconnexion
const SEL = process.env.SALT_SECRET || crypto.randomBytes(32).toString('hex');

const THEMES = {
  anime: ['Quel anime conseillerais-tu à un débutant ?', 'Quel personnage de manga te ressemble le plus ?', 'Quel arc t’a le plus marqué, sans divulgâcher la fin ?'],
  libre: ['Quel est ton meilleur souvenir de cette année ?', 'Ataya : plutôt le premier ou le troisième verre ?', 'Quel coin du Sénégal recommandes-tu ?'],
  debats: ['Faut-il quitter son pays pour réussir ?', 'Les réseaux sociaux rapprochent-ils vraiment ?', 'Quelle mesure changerait le plus le quotidien ?'],
  culture: ['Quel fait historique t’a le plus surpris ?', 'Quel pays rêves-tu de découvrir, et pourquoi ?', 'Quel proverbe wolof te parle le plus ?'],
  religion: ['Quel enseignement t’accompagne au quotidien ?', 'Comment prépares-tu les grandes fêtes ?', 'Quelle valeur spirituelle manque le plus aujourd’hui ?'],
  travail: ['Quel métier rêvais-tu de faire enfant ?', 'Salariat ou indépendance : ton choix ?', 'Quel conseil pour une première recherche d’emploi ?'],
  etudes: ['Quelle matière t’a le plus marqué ?', 'Comment tiens-tu en période d’examens ?', 'Quelle compétence l’école devrait-elle enseigner ?'],
  sport: ['Ton meilleur souvenir des Lions de la Teranga ?', 'Lutte ou football : que regardes-tu en premier ?', 'Quel sport pratiques-tu vraiment ?'],
  gaming: ['Quel jeu t’a pris le plus d’heures ?', 'Mobile, console ou PC ?', 'Quel jeu devrait se dérouler à Dakar ?'],
  musique: ['Quel morceau tourne en boucle chez toi ?', 'Mbalax, rap galsen ou autre ?', 'Quel artiste mérite plus de reconnaissance ?'],
  tech: ['Quelle application manque au Sénégal ?', 'Quel outil numérique t’a changé la vie ?', 'Quel projet lancerais-tu avec un petit budget ?']
};

/* ------------------------------------------------------------
 * Modération : blocage du message seulement (aucun bannissement)
 * ------------------------------------------------------------ */
const SUBSTITUTIONS = { '@': 'a', '4': 'a', '3': 'e', '0': 'o', '1': 'i', '$': 's', '5': 's' };

/* Liste A : mots bloqués seuls (mot entier, après normalisation). */
const LISTE_A = [
  'khour', 'khourr', 'xour', 'xourr', 'hour', 'hourr', 'kour', 'abo', 'abbo',
  'katante', 'kattante', 'katou', 'katma', 'katla', 'thiaga', 'thiega', 'caga', 'tiaga',
  'gordjiguene', 'goordjiguene', 'gordjiguen', 'goordjiguen', 'gdj', 'pd', 'pede', 'tapette', 'fiotte',
  'domou haram', 'domou kharam', 'domou xaram', 'sa ndeye', 'sa ndey', 'sa baye', 'sa mame', 'sa yaye',
  'plancul', 'planq', 'nude', 'nudes', 'porno', 'sodomie', 'fellation', 'branlette', 'masturbation',
  'fdp', 'ntm', 'salope', 'connard', 'connasse'
];

/* Liste B : expressions et tournures (goor, djigeen, oustaz... ne sont jamais bloqués seuls). */
const LISTE_B = [
  'goor nga wala djigeen', 'goor wala djigeen', 'goor wala jigeen', 'jigeen wala goor', 'djigeen wala goor',
  'gor wala jigen', 'goor nga wala jigeen', 'khana goor nga', 'khana djigeen nga', 'khana jigeen nga',
  'goor nga walla', 'jigeen nga walla',
  'h ou f', 'f ou h', 'khana h nga', 'khana f nga', 'h nga wala f', 'f nga wala h', 'tes h ou f',
  'tu es h ou f', 'homme ou femme', 'femme ou homme',
  'abo wala yaay fall', 'abo wala yay fall', 'yaay fall wala abo', 'yay fall wala abo',
  'ya oustaz wala ya seyda', 'ya ouztaz wala ya seyda', 'oustaz wala seyda', 'ouztaz wala seyda',
  'seyda wala oustaz', 'seyda wala ouztaz', 'oustaz wala sokhna', 'sokhna wala oustaz',
  'mec ou meuf', 'meuf ou mec', 'gars ou fille', 'fille ou gars', 'fille ou garcon', 'garcon ou fille',
  'xx ou xy', 'xy ou xx', 'm ou f', 'f ou m',
  'goor ak goor', 'gor ak gor', 'djigeen ak djigeen', 'jigeen ak jigeen',
  'actif ou passif', 'act ou pass', 'a ou p', 'entre mec', 'entre mecs', 'entre hommes',
  'plan discret', 'rencontre discrete', 'rencontre discret', 'plan cul', 'plan q', 'plan sexe',
  'appel video', 'video call',
  'kat sa', 'kat la', 'sa data', 'sama data', 'sa koy', 'sama koy', 'mathie koy', 'macc koy',
  'namp wene', 'sa tate', 'sama tate', 'sa leuf'
];

/* Emojis détournés : sexuels, et questions de genre faites avec des emojis. */
const EMOJIS_BLOQUES = /[\u{1F346}\u{1F351}\u{1F4A6}\u{1F51E}\u{1F445}\u{1FAE6}]/u;
const EMOJI_H = '[\\u{1F466}\\u{1F468}\\u{1F9D4}\\u{1F6B9}\\u2642][\\u{1F3FB}-\\u{1F3FF}\\uFE0F]*';
const EMOJI_F = '[\\u{1F467}\\u{1F469}\\u{1F6BA}\\u2640][\\u{1F3FB}-\\u{1F3FF}\\uFE0F]*';
const LIEN_EMOJI = '[\\s\\u200D]*(?:ou|wala|walla|vs|/|\\?|,|\\||-)[\\s\\u200D]*';
const EMOJIS_GENRE = new RegExp(
  `${EMOJI_H}${LIEN_EMOJI}${EMOJI_F}|${EMOJI_F}${LIEN_EMOJI}${EMOJI_H}|${EMOJI_H}\\s*${EMOJI_F}\\s*\\?|${EMOJI_F}\\s*${EMOJI_H}\\s*\\?`, 'u'
);
const EMOJIS_ASSEMBLES = /\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*(?:\u200D\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]*)+/gu; // familles et couples : autorisés

function normaliserModeration(texte) {
  return String(texte)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[@43015$]/g, (c) => SUBSTITUTIONS[c])
    .replace(/[^a-z]+/g, ' ')
    .replace(/\b(?:[a-z] ){2,}[a-z]\b/g, (m) => m.replace(/ /g, '')) // "s e x e" -> "sexe"
    .replace(/(.)\1+/g, '$1')                                         // "khourrr" -> "khour"
    .trim();
}

/* Variantes d'orthographe ramenées à une forme unique, sur le texte et sur les listes. */
function canon(texte) {
  return texte
    .replace(/\bd?jig(?:u?e|i)?n(?:e)?\b/g, 'jigen')
    .replace(/\b(?:oustaz|ouztaz|ustaz|uztaz)\b/g, 'ustaz')
    .replace(/\b(?:seyda|sayda|sokhna|soxna)\b/g, 'seyda')
    .replace(/\bwal+a?\b/g, 'wala');
}

function motif(entree) {
  return new RegExp('\\b' + canon(normaliserModeration(entree)).split(' ').join('\\s*') + '\\b');
}
const FILTRES_A = LISTE_A.map(motif);
const FILTRES_B = LISTE_B.map(motif);

function contenuInterdit(texte) {
  const brut = String(texte);
  if (EMOJIS_BLOQUES.test(brut)) return true;
  if (EMOJIS_GENRE.test(brut.replace(EMOJIS_ASSEMBLES, ' '))) return true;
  // avec et sans apostrophes : "t'es h ou f" et "tes h ou f"
  const versions = [brut, brut.replace(/['’]/g, '')].map((t) => canon(normaliserModeration(t)));
  return versions.some((v) => FILTRES_A.some((f) => f.test(v)) || FILTRES_B.some((f) => f.test(v)));
}

/* --- Numéros de téléphone, liens et réseaux sociaux --- */
const CHIFFRES = {
  zero: '0', un: '1', deux: '2', trois: '3', quatre: '4', cinq: '5', six: '6', sept: '7', huit: '8', neuf: '9',
  dix: '10', onze: '11', douze: '12', treize: '13', quatorze: '14', quinze: '15', seize: '16', vingt: '20',
  trente: '30', quarante: '40', cinquante: '50', soixante: '60', cent: '100',
  tus: '0', benn: '1', naar: '2', nett: '3', nent: '4', juroom: '5', fukk: '10'
};
const MOTS_CHIFFRES = new RegExp('\\b(' + Object.keys(CHIFFRES).join('|') + ')\\b', 'g');
const LIENS = /https?|www\.|wa\.me|t\.me|instagram|\binsta\b|snap(chat)?\b|tik\s*tok|facebook|\bwhats\s*app|telegram|[a-z0-9-]\s*(\.|\bpoint\b|\bdot\b)(com|sn|net|org|io|me|fr)\b|(^|\s)@[a-z0-9_.]{2,}/;

function sansAccents(texte) {
  return String(texte).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function contientContact(texte, user) {
  const brut = sansAccents(texte);
  if (LIENS.test(brut)) return true;
  if (/\b(sept (sept|huit|six|zero|cinq)|trois trois)\b/.test(brut)) return true;
  const chiffres = brut.replace(/-/g, ' ').replace(MOTS_CHIFFRES, (m) => CHIFFRES[m]);
  if (/(\+|00)\s*221/.test(chiffres)) return true;
  const suites = chiffres.match(/\d(?:[\s.,_\-/()*]*\d)*/g) || [];
  if (suites.some((x) => x.replace(/\D/g, '').length >= 7)) return true;
  // Numéro découpé en plusieurs messages faits uniquement de chiffres
  if (/^[\d\s.,_\-/()+*]+$/.test(chiffres)) {
    user.suite += chiffres.replace(/\D/g, '');
    return user.suite.length >= 7;
  }
  user.suite = '';
  return false;
}

/* Blocages et bannissements : en mémoire vive, remis à zéro au redémarrage. */
const blockedPairs = new Set();
const signaleurs = new Map(); // empreinte signalée -> Set des empreintes signalantes
const bannis = new Map();     // empreinte -> fin du bannissement
const paire = (a, b) => [a, b].sort().join(':');

function estBanni() {
  return false; // bannissements désactivés
}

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
  // WebSocket pur : plus de polling HTTP, beaucoup moins de requêtes et de mémoire à forte charge.
  transports: ['websocket'],
  perMessageDeflate: false,
  allowUpgrades: true,
  allowEIO3: true,            // accepte aussi les anciens clients Socket.io (protocole v3)
  connectTimeout: 45000,      // laisse le temps au premier échange après un réveil
  // Le CORS ne protège pas le WebSocket : on vérifie aussi l'origine à la main.
  allowRequest: (req, callback) => {
    callback(null, origineAutorisee(req.headers.origin));
  },
  maxHttpBufferSize: 4096, // 4 Ko max par paquet : suffisant pour 500 caractères
  pingInterval: 25000,
  pingTimeout: 90000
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
  res.json({ ok: true, enLigne: enLigne() });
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

/* --- Quiz de culture générale sur le Sénégal : la 1re réponse de chaque liste est la bonne --- */
const QUIZ = [
  ['Quel jour fête-t-on l’indépendance du Sénégal ?', '4 avril', '20 août', '1er janvier'],
  ['Qui fut le premier président du Sénégal ?', 'Léopold Sédar Senghor', 'Abdou Diouf', 'Mamadou Dia'],
  ['Qui a fondé le mouridisme ?', 'Cheikh Ahmadou Bamba', 'El Hadj Malick Sy', 'El Hadj Oumar Tall'],
  ['Dans quelle ville se tient le Grand Magal ?', 'Touba', 'Tivaouane', 'Kaolack'],
  ['Quelle île est un lieu de mémoire de la traite négrière ?', 'Gorée', 'Ngor', 'Carabane'],
  ['Quel est l’autre nom du lac Rose ?', 'Lac Retba', 'Lac de Guiers', 'Lac Tanma'],
  ['Quelle ville est célèbre pour le pont Faidherbe ?', 'Saint-Louis', 'Ziguinchor', 'Thiès'],
  ['Dans quel pays les Lions ont-ils remporté la CAN 2021 ?', 'Cameroun', 'Égypte', 'Gabon'],
  ['Le parc du Djoudj est surtout connu pour ses...', 'Oiseaux', 'Éléphants', 'Gorilles'],
  ['Quel fleuve sépare le Sénégal de la Mauritanie ?', 'Sénégal', 'Gambie', 'Casamance'],
  ['Qui a écrit « Une si longue lettre » ?', 'Mariama Bâ', 'Aminata Sow Fall', 'Ken Bugul'],
  ['Quelle ville est connue pour le Gamou des tidjanes ?', 'Tivaouane', 'Touba', 'Mbour']
];
const melanger = (liste) => liste.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((p) => p[1]);
function envoyerQuiz(u) {
  if (u.quiz && !u.absent) {
    u.socket.emit('quiz', { question: u.quiz.question, choix: u.quiz.choix, repondu: u.quiz.reponses.has(u.id) });
  }
}

/** Diffuse le nombre d'utilisateurs connectés. */
function enLigne() {
  return Array.from(users.values()).filter((u) => !u.absent).length;
}
// Un seul envoi global toutes les 5 secondes (jamais à chaque connexion / déconnexion).
setInterval(() => io.emit('online_count', io.engine.clientsCount), 5000);

/** Envoi confirmé : le message reste en attente tant que le destinataire ne l'a pas reçu. */
function livrer(dest, message) {
  dest.attente.set(message.id, message);
  if (dest.attente.size > 50) dest.attente.delete(dest.attente.keys().next().value);
  if (!dest.absent) dest.socket.emit('message', message, () => dest.attente.delete(message.id));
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
  user.messages.clear();
  user.attente.clear();
  user.quiz = null;
  user.score = 0;
  if (!user.partner) return;
  const autre = users.get(user.partner);
  user.partner = null;
  if (autre) {
    autre.partner = null;
    autre.messages.clear();
    autre.attente.clear();
    autre.quiz = null;
    autre.score = 0;
    if (prevenir) autre.socket.emit('partner_left');
  }
}

function associer(a, b) {
  a.dernier = b.id;
  b.dernier = a.id;
  a.partner = b.id;
  b.partner = a.id;
  const salon = salonEffectif(a.salon, b.salon);
  const theme = a.theme === 'libre' ? b.theme : a.theme;
  const sujet = THEMES[theme][Math.floor(Math.random() * THEMES[theme].length)];
  a.socket.emit('matched', { room: salon, theme, icebreaker: sujet, partnerCountry: b.pays });
  b.socket.emit('matched', { room: salon, theme, icebreaker: sujet, partnerCountry: a.pays });
}

/** Thème strict : on ne s'associe qu'avec exactement le même choix. */
function peuventMatcher(a, b) {
  return !a.absent && !b.absent && a.theme === b.theme
    && a.dernier !== b.id && b.dernier !== a.id
    && salonsCompatibles(a.salon, b.salon)
    && !blockedPairs.has(paire(a.empreinte, b.empreinte));
}

/** Ne compare que les personnes du même thème (theme === null : tous les thèmes). */
function traiterFile(theme = null) {
  file = file.filter((id) => users.has(id));
  const ids = theme === null ? file.slice() : file.filter((id) => users.get(id).theme === theme);
  const pris = new Set();
  for (let i = 0; i < ids.length; i++) {
    if (pris.has(ids[i])) continue;
    const a = users.get(ids[i]);
    for (let j = i + 1; j < ids.length; j++) {
      if (pris.has(ids[j])) continue;
      const b = users.get(ids[j]);
      if (a.theme === b.theme && peuventMatcher(a, b)) {
        pris.add(ids[i]);
        pris.add(ids[j]);
        associer(a, b);
        break;
      }
    }
  }
  if (pris.size) file = file.filter((id) => !pris.has(id));
}

function supprimer(user) {
  clearTimeout(user.minuteur);
  retirerDeLaFile(user.id);
  quitterPartenaire(user, true);
  users.delete(user.id);
}

/* ------------------------------------------------------------
 * 5. Gestion des connexions
 * ---------------------------------------------------------- */
io.on('connection', (socket) => {
  const pays = detecterPays(socket);
  const empreinte = crypto.createHash('sha256').update(SEL + ipDuClient(socket)).digest('hex');
  if (estBanni(empreinte)) {
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }
  const recu = socket.handshake.auth && socket.handshake.auth.token;
  const token = typeof recu === 'string' && /^[a-zA-Z0-9-]{20,64}$/.test(recu) ? recu : crypto.randomUUID();
  let user = users.get(token);
  if (user) {
    const ancien = user.socket;
    clearTimeout(user.minuteur);
    user.socket = socket;
    user.absent = false;
    if (ancien.id !== socket.id) ancien.disconnect(true);
  } else {
    user = {
      id: token, socket, pays, empreinte,
      salon: 'all', theme: 'libre', partner: null, absent: false, minuteur: null,
      messages: new Map(), attente: new Map(), suite: '',
      blocages: 0, horodatages: [], dernierFind: 0
    };
    users.set(token, user);
  }
  const partenaireActuel = user.partner && users.get(user.partner);
  socket.emit('session', {
    state: partenaireActuel ? 'matched' : 'none',
    theme: user.theme,
    room: partenaireActuel ? salonEffectif(user.salon, partenaireActuel.salon) : user.salon,
    away: Boolean(partenaireActuel && partenaireActuel.absent)
  });
  if (partenaireActuel && !partenaireActuel.absent) partenaireActuel.socket.emit('partner_back');
  for (const message of user.attente.values()) livrer(user, message);
  envoyerQuiz(user);
  socket.emit('online_count', io.engine.clientsCount);

  /* --- Quiz à deux --- */
  socket.on('quiz_start', () => {
    const autre = user.partner && users.get(user.partner);
    if (!autre || user.quiz) return;
    const [question, bonne, ...fausses] = QUIZ[Math.floor(Math.random() * QUIZ.length)];
    const quiz = { question, bonne, choix: melanger([bonne, ...fausses]), reponses: new Map() };
    user.quiz = autre.quiz = quiz;
    envoyerQuiz(user);
    envoyerQuiz(autre);
  });
  socket.on('quiz_answer', (choix) => {
    const autre = user.partner && users.get(user.partner);
    const quiz = user.quiz;
    if (!autre || !quiz || !quiz.choix.includes(choix) || quiz.reponses.has(user.id)) return;
    quiz.reponses.set(user.id, choix);
    if (quiz.reponses.size < 2) return;
    for (const u of [user, autre]) if (quiz.reponses.get(u.id) === quiz.bonne) u.score = (u.score || 0) + 1;
    for (const [u, v] of [[user, autre], [autre, user]]) {
      u.quiz = null;
      u.socket.emit('quiz_result', {
        bonne: quiz.bonne, toi: quiz.reponses.get(u.id), lui: quiz.reponses.get(v.id),
        score: u.score || 0, scoreLui: v.score || 0
      });
    }
  });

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

    if (estBanni(user.empreinte)) {
      socket.emit('banned');
      supprimer(user);
      socket.disconnect(true);
      return;
    }
    user.salon = salon;
    user.theme = donnees && Object.prototype.hasOwnProperty.call(THEMES, donnees.theme) ? donnees.theme : 'libre';
    file.push(user.id);
    socket.emit('searching');
    traiterFile(user.theme);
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
  socket.on('send_message', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const partenaire = user.partner && users.get(user.partner);
    if (!partenaire) return ack({ ok: false });

    const maintenant = Date.now();
    user.horodatages = user.horodatages.filter((t) => maintenant - t < FLOOD_FENETRE_MS);
    if (user.horodatages.length >= FLOOD_MAX) {
      socket.emit('flood_warning', { message: 'Doucement, tu écris trop vite.' });
      return ack({ ok: false });
    }
    if (!donnees || typeof donnees.text !== 'string') return ack({ ok: false });
    const propre = nettoyerTexte(donnees.text).slice(0, MAX_MESSAGE);
    if (!propre) return ack({ ok: false });
    user.horodatages.push(maintenant);

    if (contenuInterdit(propre)) return ack({ ok: false, bloque: true, motif: 'interdit' });
    if (contientContact(propre, user)) return ack({ ok: false, bloque: true, motif: 'contact' });

    // La citation est reconstruite ici : le client ne peut pas inventer un texte cité.
    const idCite = donnees.replyTo && typeof donnees.replyTo.id === 'string' ? donnees.replyTo.id : '';
    const cite = user.messages.get(idCite);
    const id = crypto.randomUUID();
    const extrait = propre.slice(0, 120);
    user.messages.set(id, { text: extrait, sender: 'me' });
    partenaire.messages.set(id, { text: extrait, sender: 'them' });
    for (const liste of [user.messages, partenaire.messages]) {
      if (liste.size > 100) liste.delete(liste.keys().next().value);
    }
    const vuParAutre = cite
      ? { id: idCite, text: echapperHtml(cite.text), sender: cite.sender === 'me' ? 'them' : 'me' }
      : null;
    livrer(partenaire, { id, text: echapperHtml(propre), replyTo: vuParAutre });
    ack({ ok: true, id });
  });

  /* --- Indicateur de frappe --- */
  socket.on('typing', (estEnTrainDEcrire) => {
    if (!user.partner) return;
    const partenaire = users.get(user.partner);
    if (partenaire) partenaire.socket.emit('typing', Boolean(estEnTrainDEcrire));
  });

  /* --- Signalement : coupe, bloque la paire, bannit après 3 signaleurs --- */
  socket.on('report', () => {
    const partenaire = user.partner && users.get(user.partner);
    if (!partenaire) return;
    const cible = partenaire.empreinte;
    blockedPairs.add(paire(user.empreinte, cible));
    if (!signaleurs.has(cible)) signaleurs.set(cible, new Set());
    signaleurs.get(cible).add(user.empreinte);
    quitterPartenaire(user, true);
    socket.emit('report_ack');
  });

  /* --- Déconnexion : 45 secondes pour revenir --- */
  socket.on('disconnect', () => {
    if (user.socket !== socket || users.get(user.id) !== user) return;
    user.absent = true;
    retirerDeLaFile(user.id);
    const autre = user.partner && users.get(user.partner);
    if (autre && !autre.absent) autre.socket.emit('partner_away');
    user.minuteur = setTimeout(() => supprimer(user), GRACE_MS);
  });
});

/* ------------------------------------------------------------
 * 6. Tâche périodique : retente le matchmaking par sécurité.
 * ---------------------------------------------------------- */
setInterval(traiterFile, 2000);

/* Purge mémoire : toutes les 60 s, retire les anciennes entrées des Map. */
setInterval(() => {
  const maintenant = Date.now();
  for (const [empreinte, fin] of bannis) {
    if (fin <= maintenant) bannis.delete(empreinte);
  }
  const connectees = new Set();
  for (const u of users.values()) connectees.add(u.empreinte);
  for (const cible of signaleurs.keys()) {
    if (!connectees.has(cible)) signaleurs.delete(cible);
  }
}, 60000);

/* ------------------------------------------------------------
 * 7. Démarrage
 * ---------------------------------------------------------- */
server.listen(PORT, () => {
  console.log(`Waxtaan est lancé sur http://localhost:${PORT}`);
  console.log(`Filtre géographique : ${ENABLE_GEO_FILTER ? 'ACTIVÉ' : 'désactivé'}`);
  console.log(`Origines autorisées : ${ORIGINES_AUTORISEES.length ? ORIGINES_AUTORISEES.join(', ') : '(aucune, localhost uniquement)'}`);
});
