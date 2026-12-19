/**
 * WAXTAAN : serveur de chat anonyme et éphémère
 * ------------------------------------------------------------
 * - Ce serveur est hébergé sur Render. La page (HTML) est
 *   hébergée à part sur Vercel et s'y connecte via Socket.io.
 * - Tout vit en mémoire vive (RAM) : aucune base de données,
 *   aucun historique, aucun journal de messages.
 * - Matchmaking par salon : "all" | "senegal" | "diaspora".
 * - Anti-flood, échappement HTML, limite de taille.
 * - WebSocket pur (pas de polling) : consommation mémoire divisée par ~3.
 * - Discussion conservée 60 s après une coupure (écran verrouillé, 4G).
 *
 * COMMANDE DE DÉMARRAGE RENDER (Settings > Start Command) :
 *     node --max-old-space-size=420 server.js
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
const GRACE_MS = 60000;                 // la salle reste ouverte 60 s après une coupure
const TOKEN_RE = /^[a-zA-Z0-9-]{20,64}$/;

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
// Interrupteurs de modération : false = aucun blocage, true = filtre actif.
const MODERATION_MOTS = false;      // mots interdits, questions de genre, drague (listes A et B)
const MODERATION_CONTACTS = false;  // numéros de téléphone, liens, réseaux sociaux
const MAX_MESSAGE = 500;            // caractères par message
const FLOOD_MAX = 5;                // messages max…
const FLOOD_FENETRE_MS = 3000;      // …par fenêtre de 3 secondes
const FIND_MATCH_MIN_MS = 400;      // anti-spam du bouton "Suivant"
const BAN_MS = 2 * 60 * 60 * 1000; // bannissement après 3 signalements distincts
const BLOCAGE_MS = 24 * 60 * 60 * 1000; // un signalement bloque la paire 24 h (puis purge mémoire)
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
  'domou haram', 'domou kharam', 'domou xaram', 'sa ndeye', 'sa ndey', 'sa baye', 'sa mame', 'sa yaye',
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
const blockedPairs = new Map(); // paire d'empreintes -> fin du blocage
const signaleurs = new Map();   // empreinte signalée -> { par: Set des empreintes signalantes, depuis }
const bannis = new Map();       // empreinte -> fin du bannissement
const paire = (a, b) => [a, b].sort().join(':');
function pairBloquee(cle) {
  const fin = blockedPairs.get(cle);
  if (!fin) return false;
  if (fin <= Date.now()) { blockedPairs.delete(cle); return false; }
  return true;
}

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
  // WebSocket pur : pas de requêtes HTTP de polling, donc beaucoup moins de mémoire par client.
  transports: ['websocket'],
  allowUpgrades: false,
  perMessageDeflate: false,   // pas de compression par socket (RAM et CPU à 1 000+ connectés)
  httpCompression: false,
  allowEIO3: true,            // accepte aussi les anciens clients Socket.io (protocole v3)
  connectTimeout: 45000,      // laisse le temps au premier échange après un réveil
  // Le CORS ne protège pas le WebSocket : on vérifie aussi l'origine à la main.
  allowRequest: (req, callback) => {
    callback(null, origineAutorisee(req.headers.origin));
  },
  maxHttpBufferSize: 4096,     // 4 Ko max par paquet : suffisant pour 500 caractères
  pingInterval: 25000,
  pingTimeout: 90000           // 90 s : survit aux micro-coupures 4G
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

/* --- Quiz à deux : 50 questions ou plus par thème ---
 * Chaque question : [intitulé, bonne réponse, mauvaise 1, mauvaise 2].
 * La bonne réponse est toujours en première position dans la banque (les choix sont mélangés à l'envoi).
 * Le quiz pioche uniquement dans le thème de la salle, sans jamais répéter une question dans une même discussion. */
const QUIZ_PAR_THEME = {
  libre: [
    ['Quelle est la capitale du Sénégal ?', 'Dakar', 'Thiès', 'Saint-Louis'],
    ['Quel jour fête-t-on l’indépendance du Sénégal ?', '4 avril', '20 août', '1er janvier'],
    ['Qui fut le premier président du Sénégal ?', 'Léopold Sédar Senghor', 'Abdou Diouf', 'Mamadou Dia'],
    ['Qui a fondé le mouridisme ?', 'Cheikh Ahmadou Bamba', 'El Hadj Malick Sy', 'El Hadj Oumar Tall'],
    ['Dans quelle ville se tient le Grand Magal ?', 'Touba', 'Tivaouane', 'Kaolack'],
    ['Quelle île est un lieu de mémoire de la traite négrière ?', 'Gorée', 'Ngor', 'Carabane'],
    ['Quel est l’autre nom du lac Rose ?', 'Lac Retba', 'Lac de Guiers', 'Lac Tanma'],
    ['Quelle ville est célèbre pour le pont Faidherbe ?', 'Saint-Louis', 'Ziguinchor', 'Thiès'],
    ['Dans quel pays se jouait la CAN remportée par le Sénégal en 2022 ?', 'Cameroun', 'Égypte', 'Gabon'],
    ['Le parc du Djoudj est surtout connu pour ses...', 'Oiseaux', 'Éléphants', 'Gorilles'],
    ['Quel fleuve sépare le Sénégal de la Mauritanie ?', 'Sénégal', 'Gambie', 'Casamance'],
    ['Qui a écrit « Une si longue lettre » ?', 'Mariama Bâ', 'Aminata Sow Fall', 'Ken Bugul'],
    ['Quelle ville est connue pour le Gamou des tidjanes ?', 'Tivaouane', 'Touba', 'Mbour'],
    ['Quelle est la monnaie utilisée au Sénégal ?', 'Franc CFA', 'Dalasi', 'Cedi'],
    ['Quel plat est préparé avec du poulet, des oignons et du citron ?', 'Yassa', 'Thieboudienne', 'Soupou kandia'],
    ['Quelle boisson est faite à partir de fleurs d’hibiscus ?', 'Bissap', 'Gnamakoudji', 'Bouye'],
    ['Comment appelle-t-on le thé vert préparé en trois services ?', 'Ataya', 'Kinkéliba', 'Café Touba'],
    ['Quelle langue nationale est la plus parlée au Sénégal ?', 'Wolof', 'Pulaar', 'Sérère'],
    ['Quelle est la langue officielle du Sénégal ?', 'Français', 'Wolof', 'Anglais'],
    ['Quel sport est considéré comme le sport national du Sénégal ?', 'La lutte', 'Le football', 'Le basket'],
    ['Quel pays est presque enclavé dans le Sénégal ?', 'La Gambie', 'La Guinée-Bissau', 'La Mauritanie'],
    ['Combien de régions compte le Sénégal ?', '14', '10', '12'],
    ['Ziguinchor est la grande ville de quelle région naturelle ?', 'La Casamance', 'Le Sine-Saloum', 'Le Fouta'],
    ['Dans quelle ville se trouve le Monument de la Renaissance africaine ?', 'Dakar', 'Thiès', 'Touba'],
    ['Quel animal est le symbole de l’équipe nationale de football du Sénégal ?', 'Le lion', 'Le léopard', 'L’éléphant'],
    ['De quelle couleur est l’étoile du drapeau du Sénégal ?', 'Verte', 'Rouge', 'Jaune'],
    ['Quel arbre géant est un symbole du paysage sénégalais ?', 'Le baobab', 'L’eucalyptus', 'Le sapin'],
    ['Dans quelle ville se tient le festival Saint-Louis Jazz ?', 'Saint-Louis', 'Dakar', 'Mbour'],
    ['Quelle fête musulmane est appelée Tabaski au Sénégal ?', 'L’Aïd el-Kébir', 'L’Aïd el-Fitr', 'Le Mawlid'],
    ['Comment appelle-t-on la fête de fin du Ramadan au Sénégal ?', 'Korité', 'Tabaski', 'Gamou'],
    ['Que signifie le mot wolof « teranga » ?', 'L’hospitalité', 'Le thé', 'Une danse'],
    ['Sur quelle presqu’île est située Dakar ?', 'La presqu’île du Cap-Vert', 'La Petite Côte', 'Le delta du Saloum'],
    ['Quel point est le plus à l’ouest de l’Afrique continentale ?', 'La pointe des Almadies', 'Cap Skirring', 'La pointe de Sangomar'],
    ['Quelle station balnéaire est située en Casamance ?', 'Cap Skirring', 'Saly', 'Popenguine'],
    ['Saly se trouve près de quelle ville ?', 'Mbour', 'Thiès', 'Kaolack'],
    ['Quel est l’indicatif téléphonique du Sénégal ?', '+221', '+225', '+223'],
    ['Quel océan borde le Sénégal ?', 'L’océan Atlantique', 'L’océan Indien', 'L’océan Pacifique'],
    ['Quel train express régional relie Dakar à Diamniadio ?', 'Le TER', 'Le Petit Train bleu', 'Le Dakar-Niger'],
    ['Comment s’appelle l’aéroport international situé à Diass ?', 'Blaise Diagne', 'Léopold Sédar Senghor', 'Abdou Diouf'],
    ['Quelle université de Dakar porte le nom d’un célèbre historien et égyptologue ?', 'Cheikh Anta Diop', 'Gaston Berger', 'Assane Seck'],
    ['Qui a écrit « L’Aventure ambiguë » ?', 'Cheikh Hamidou Kane', 'Ousmane Sembène', 'Birago Diop'],
    ['Quel cinéaste est surnommé le père du cinéma africain ?', 'Ousmane Sembène', 'Djibril Diop Mambéty', 'Mahama Johnson Traoré'],
    ['Quel film de Mati Diop a reçu le Grand Prix à Cannes en 2019 ?', 'Atlantique', 'Touki Bouki', 'Hyènes'],
    ['Quel est le nom wolof de la lutte sénégalaise ?', 'Laamb', 'Mbalax', 'Ndëpp'],
    ['Quel tambour est emblématique des fêtes sénégalaises ?', 'Le sabar', 'Le djembé', 'Le balafon'],
    ['Qui a écrit « Le Ventre de l’Atlantique » ?', 'Fatou Diome', 'Mariama Bâ', 'Aminata Sow Fall'],
    ['Quel plat est considéré comme le plat national du Sénégal ?', 'Le thieboudienne', 'Le mafé', 'Le yassa'],
    ['Quel plat est un ragoût à base de pâte d’arachide ?', 'Le mafé', 'Le thiéré', 'Le yassa'],
    ['Quelle céréale est à la base du thiéré ?', 'Le mil', 'Le riz', 'Le maïs'],
    ['Avec quel fruit prépare-t-on le jus de bouye ?', 'Le fruit du baobab', 'La mangue', 'Le tamarin'],
    ['Quel est le nom du jus de gingembre très populaire au Sénégal ?', 'Gnamakoudji', 'Bissap', 'Ditax'],
    ['Qui a écrit les paroles de l’hymne national du Sénégal ?', 'Léopold Sédar Senghor', 'Cheikh Anta Diop', 'Birago Diop']
  ],
  anime: [
    ['Qui est l’auteur du manga One Piece ?', 'Eiichiro Oda', 'Masashi Kishimoto', 'Akira Toriyama'],
    ['Quel est le rêve de Luffy dans One Piece ?', 'Devenir le Roi des pirates', 'Trouver All Blue', 'Devenir le meilleur épéiste du monde'],
    ['Quelle est la fonction de Nami dans l’équipage de Luffy ?', 'Navigatrice', 'Médecin', 'Archéologue'],
    ['Quel est le rôle de Sanji à bord du navire de Luffy ?', 'Cuisinier', 'Médecin', 'Navigateur'],
    ['Quel est le nom du village du ninja Naruto ?', 'Konoha', 'Suna', 'Kiri'],
    ['Qui est l’auteur de Naruto ?', 'Masashi Kishimoto', 'Tite Kubo', 'Hajime Isayama'],
    ['Qui est le sensei de l’équipe 7 dans Naruto ?', 'Kakashi Hatake', 'Jiraiya', 'Iruka Umino'],
    ['Quel démon est scellé en Naruto ?', 'Kyubi, le renard à neuf queues', 'Shukaku', 'Gyuki'],
    ['Qui est l’auteur de Dragon Ball ?', 'Akira Toriyama', 'Eiichiro Oda', 'Hiromu Arakawa'],
    ['Quel est le nom saiyan de Son Goku ?', 'Kakarot', 'Vegeta', 'Raditz'],
    ['Quelle technique est la signature de Goku ?', 'Le Kamehameha', 'Le Final Flash', 'Le Galick Gun'],
    ['Qui est le prince des Saiyans ?', 'Vegeta', 'Piccolo', 'Trunks'],
    ['Combien de Dragon Balls faut-il réunir pour invoquer Shenron ?', '7', '5', '9'],
    ['Qui est l’auteur de L’Attaque des Titans ?', 'Hajime Isayama', 'Tsugumi Ohba', 'Yoshihiro Togashi'],
    ['Comment s’appelle le héros de L’Attaque des Titans ?', 'Eren Jäger', 'Armin Arlert', 'Jean Kirstein'],
    ['Quel soldat est surnommé le plus fort de l’humanité dans L’Attaque des Titans ?', 'Livaï Ackerman', 'Erwin Smith', 'Reiner Braun'],
    ['Comment s’appelle le dieu de la mort qui suit Light dans Death Note ?', 'Ryuk', 'Rem', 'Gelus'],
    ['Quel est le nom de code du détective qui traque Kira dans Death Note ?', 'L', 'Near', 'Mello'],
    ['Comment s’appellent les frères héros de Fullmetal Alchemist ?', 'Edward et Alphonse Elric', 'Roy et Riza', 'Scar et Envy'],
    ['Quel réalisateur a cofondé le studio Ghibli et réalisé Le Voyage de Chihiro ?', 'Hayao Miyazaki', 'Makoto Shinkai', 'Mamoru Hosoda'],
    ['Quel film de Makoto Shinkai est sorti en 2016 ?', 'Your Name', 'Les Enfants du temps', 'Suzume'],
    ['Quel film de Miyazaki met en scène une jeune sorcière livreuse ?', 'Kiki la petite sorcière', 'Ponyo sur la falaise', 'Arrietty'],
    ['Dans quel film Chihiro travaille-t-elle dans des bains pour les esprits ?', 'Le Voyage de Chihiro', 'Princesse Mononoké', 'Le Château ambulant'],
    ['Quel est le numéro de Pikachu dans le Pokédex national ?', '25', '1', '150'],
    ['Comment s’appelle le héros de l’anime Pokémon en version française ?', 'Sacha', 'Pierre', 'Ondine'],
    ['Comment s’appelle le héros de My Hero Academia ?', 'Izuku Midoriya', 'Katsuki Bakugo', 'Shoto Todoroki'],
    ['Comment s’appelle le héros de Demon Slayer ?', 'Tanjiro Kamado', 'Zenitsu Agatsuma', 'Inosuke Hashibira'],
    ['Comment s’appelle la sœur de Tanjiro, transformée en démon ?', 'Nezuko', 'Shinobu', 'Kanao'],
    ['Qui est l’auteur de Bleach ?', 'Tite Kubo', 'Kohei Horikoshi', 'Gege Akutami'],
    ['Comment s’appelle le roi des fléaux dans Jujutsu Kaisen ?', 'Sukuna', 'Mahito', 'Geto'],
    ['Quel est le prénom du héros de Hunter x Hunter ?', 'Gon', 'Kurapika', 'Leorio'],
    ['Comment s’appelle le meilleur ami de Gon dans Hunter x Hunter ?', 'Killua Zoldyck', 'Kurapika', 'Hisoka'],
    ['Qui est l’auteur du manga Sailor Moon ?', 'Naoko Takeuchi', 'Rumiko Takahashi', 'Hiromu Arakawa'],
    ['Quel mecha est piloté par Shinji Ikari dans Evangelion ?', 'L’Eva-01', 'Le RX-78-2', 'Gurren Lagann'],
    ['Comment s’appelle le héros de One Punch Man ?', 'Saitama', 'Genos', 'Garou'],
    ['Comment s’appelle le cyborg disciple de Saitama ?', 'Genos', 'Sonic le Sonique', 'Tatsumaki'],
    ['Quel sport est au cœur de Haikyu !! ?', 'Le volley-ball', 'Le basket-ball', 'Le tennis'],
    ['Quel sport est au cœur de Slam Dunk ?', 'Le basket-ball', 'Le baseball', 'Le football'],
    ['Quel est le titre français de Captain Tsubasa ?', 'Olive et Tom', 'Goal Fever', 'Les Mystérieuses Cités d’or'],
    ['Quel est le titre français de Saint Seiya ?', 'Les Chevaliers du Zodiaque', 'Ken le survivant', 'Dragon Ball Z'],
    ['Quel est le titre français de Hokuto no Ken ?', 'Ken le survivant', 'Cobra', 'Dr Slump'],
    ['Qui est surnommé le dieu du manga et a créé Astro Boy ?', 'Osamu Tezuka', 'Leiji Matsumoto', 'Go Nagai'],
    ['Quel est le titre français de UFO Robo Grendizer ?', 'Goldorak', 'Albator', 'Capitaine Flam'],
    ['Quel pirate de l’espace a été créé par Leiji Matsumoto ?', 'Albator', 'Goldorak', 'Capitaine Flam'],
    ['Comment appelle-t-on une bande dessinée japonaise ?', 'Un manga', 'Un anime', 'Un cosplay'],
    ['Que désigne le mot « cosplay » ?', 'Se déguiser en personnage', 'Un magazine de manga', 'Un style de dessin'],
    ['Dans quel sens lit-on traditionnellement un manga ?', 'De droite à gauche', 'De gauche à droite', 'De bas en haut'],
    ['Comment appelle-t-on un manga destiné surtout aux jeunes garçons ?', 'Shonen', 'Seinen', 'Shojo'],
    ['Comment appelle-t-on un manga destiné surtout aux jeunes filles ?', 'Shojo', 'Shonen', 'Seinen'],
    ['Quel éditeur publie le magazine Weekly Shonen Jump ?', 'Shueisha', 'Kodansha', 'Square Enix'],
    ['Comment s’appelle la petite télépathe de Spy x Family ?', 'Anya', 'Yor', 'Becky'],
    ['Quel est le nom de code de Loid Forger dans Spy x Family ?', 'Twilight', 'Fox', 'Eagle']
  ],
  debats: [
    ['En quelle année l’ONU a-t-elle été fondée ?', '1945', '1919', '1960'],
    ['Dans quelle ville se trouve le siège principal de l’ONU ?', 'New York', 'Genève', 'Paris'],
    ['En quelle année a été adoptée la Déclaration universelle des droits de l’homme ?', '1948', '1789', '1965'],
    ['Combien de membres permanents compte le Conseil de sécurité de l’ONU ?', '5', '3', '7'],
    ['Quelle organisation a remplacé l’OUA en 2002 ?', 'L’Union africaine', 'La CEDEAO', 'L’Union du Maghreb arabe'],
    ['Dans quelle ville se trouve le siège de l’Union africaine ?', 'Addis-Abeba', 'Dakar', 'Nairobi'],
    ['Dans quelle ville se trouve le siège de la CEDEAO ?', 'Abuja', 'Dakar', 'Accra'],
    ['Dans quelle ville se trouve le siège de la BCEAO ?', 'Dakar', 'Abidjan', 'Lomé'],
    ['Quel est l’âge minimum pour voter au Sénégal ?', '18 ans', '21 ans', '16 ans'],
    ['Quelle est la durée du mandat présidentiel au Sénégal depuis 2016 ?', '5 ans', '7 ans', '4 ans'],
    ['Comment s’appelle le parlement du Sénégal ?', 'L’Assemblée nationale', 'Le Sénat', 'Le Conseil constitutionnel'],
    ['Combien de députés siègent à l’Assemblée nationale du Sénégal ?', '165', '150', '120'],
    ['En quelle année a eu lieu la première alternance démocratique au Sénégal ?', '2000', '1990', '2012'],
    ['Quelle est la devise du Sénégal ?', 'Un Peuple, Un But, Une Foi', 'Unité, Travail, Progrès', 'Liberté, Égalité, Fraternité'],
    ['Quel mouvement citoyen sénégalais est né en 2011 ?', 'Y’en a marre', 'Set Setal', 'Le Balai citoyen'],
    ['Quel ancien président sénégalais a dirigé l’Organisation internationale de la Francophonie ?', 'Abdou Diouf', 'Abdoulaye Wade', 'Léopold Sédar Senghor'],
    ['Que signifie l’acronyme ONG ?', 'Organisation non gouvernementale', 'Organisation nationale générale', 'Office national de gestion'],
    ['Que signifie l’acronyme PIB ?', 'Produit intérieur brut', 'Prix intérieur brut', 'Produit international brut'],
    ['Comment appelle-t-on la hausse générale et durable des prix ?', 'L’inflation', 'La déflation', 'La récession'],
    ['Comment appelle-t-on le droit de vote pour tous les citoyens adultes ?', 'Le suffrage universel', 'Le suffrage censitaire', 'L’abstention'],
    ['Comment appelle-t-on le fait de ne pas voter ?', 'L’abstention', 'L’absentéisme', 'L’abdication'],
    ['Quel principe sépare l’État et les religions ?', 'La laïcité', 'Le fédéralisme', 'Le mercantilisme'],
    ['Quel texte fonde l’organisation d’un État ?', 'La Constitution', 'Le Code pénal', 'Un traité commercial'],
    ['Quelle institution regroupe les experts du climat de l’ONU ?', 'Le GIEC', 'L’UNESCO', 'L’OMC'],
    ['Quel accord international de 2015 vise à limiter le réchauffement climatique ?', 'L’Accord de Paris', 'Le Protocole de Kyoto', 'L’Accord de Montréal'],
    ['Quel est le principal gaz à effet de serre émis par les activités humaines ?', 'Le dioxyde de carbone', 'L’oxygène', 'L’azote'],
    ['Quelle part de la surface de la Terre est couverte d’eau ?', 'Environ 70 %', 'Environ 50 %', 'Environ 90 %'],
    ['Quelle est la population mondiale actuelle ?', 'Plus de 8 milliards', 'Environ 6 milliards', 'Plus de 10 milliards'],
    ['Quel est le pays le plus peuplé d’Afrique ?', 'Le Nigeria', 'L’Éthiopie', 'L’Égypte'],
    ['Quel est le pays le plus peuplé du monde ?', 'L’Inde', 'La Chine', 'Les États-Unis'],
    ['Qui a reçu le prix Nobel de la paix en 2014 pour son combat pour l’éducation des filles ?', 'Malala Yousafzai', 'Wangari Maathai', 'Ellen Johnson Sirleaf'],
    ['Quelle Africaine a reçu le prix Nobel de la paix en 2004 pour son action environnementale ?', 'Wangari Maathai', 'Ellen Johnson Sirleaf', 'Leymah Gbowee'],
    ['Qui est devenu président d’Afrique du Sud en 1994 après la fin de l’apartheid ?', 'Nelson Mandela', 'Desmond Tutu', 'Thabo Mbeki'],
    ['Comment s’appelait le régime de ségrégation raciale en Afrique du Sud ?', 'L’apartheid', 'La négritude', 'Le panafricanisme'],
    ['Qui fut le premier président du Ghana indépendant et un père du panafricanisme ?', 'Kwame Nkrumah', 'Julius Nyerere', 'Sékou Touré'],
    ['Combien y a-t-il d’Objectifs de développement durable (ODD) ?', '17', '10', '12'],
    ['Quelle organisation internationale s’occupe de la santé mondiale ?', 'L’OMS', 'Le FMI', 'L’UNESCO'],
    ['Dans quelle ville se trouve le siège du FMI ?', 'Washington', 'Genève', 'Londres'],
    ['Quelle institution régule le commerce international ?', 'L’OMC', 'La Banque mondiale', 'L’OCDE'],
    ['Quelle juridiction internationale juge les crimes de guerre et contre l’humanité ?', 'La Cour pénale internationale', 'L’OMC', 'Interpol'],
    ['Dans quelle ville siège la Cour internationale de justice ?', 'La Haye', 'Genève', 'Bruxelles'],
    ['Que signifie RSE dans le monde de l’entreprise ?', 'Responsabilité sociétale des entreprises', 'Revenu salarial effectif', 'Réseau social étudiant'],
    ['Quelle journée internationale célèbre-t-on le 8 mars ?', 'Les droits des femmes', 'Le travail', 'L’environnement'],
    ['En quelle année la France a-t-elle aboli définitivement l’esclavage dans ses colonies ?', '1848', '1789', '1905'],
    ['En quelle année le Sénégal a-t-il adopté la loi sur la parité dans les fonctions électives ?', '2010', '2000', '2016'],
    ['Quel est le sigle de l’Union économique et monétaire ouest-africaine ?', 'UEMOA', 'CEMAC', 'SADC'],
    ['Quelle monnaie est partagée par les pays de l’UEMOA ?', 'Le franc CFA (XOF)', 'Le naira', 'Le cedi'],
    ['Que désigne un référendum ?', 'Un vote direct des citoyens sur une question', 'Une élection de députés', 'Un recensement'],
    ['Quel droit permet à des travailleurs de cesser collectivement le travail pour revendiquer ?', 'Le droit de grève', 'Le droit d’asile', 'Le droit de réserve'],
    ['Quel droit protège une personne persécutée dans son pays en l’accueillant dans un autre ?', 'Le droit d’asile', 'Le droit de grève', 'Le droit de réserve'],
    ['Qu’appelle-t-on la diaspora ?', 'Les personnes d’un pays qui vivent à l’étranger', 'Les habitants d’une capitale', 'Un parti politique'],
    ['Que désigne le mot « corruption » ?', 'Abuser d’une fonction pour un avantage personnel', 'Une maladie contagieuse', 'Un impôt sur le revenu'],
    ['Que mesure l’Indice de développement humain (IDH) ?', 'Santé, éducation et niveau de vie', 'Le nombre d’habitants', 'La superficie d’un pays'],
    ['Quel est le sens du mot « démocratie » ?', 'Le pouvoir du peuple', 'Le pouvoir d’un seul', 'Le pouvoir des riches']
  ],
  culture: [
    ['Quelle est la capitale du Japon ?', 'Tokyo', 'Kyoto', 'Osaka'],
    ['Quel est le plus long fleuve d’Afrique ?', 'Le Nil', 'Le Congo', 'Le Niger'],
    ['Quel est le plus grand océan du monde ?', 'Le Pacifique', 'L’Atlantique', 'L’Indien'],
    ['Quel est le plus haut sommet du monde ?', 'L’Everest', 'Le K2', 'Le Kilimandjaro'],
    ['Quel est le plus haut sommet d’Afrique ?', 'Le Kilimandjaro', 'Le mont Kenya', 'Le mont Cameroun'],
    ['Quelle planète est la plus proche du Soleil ?', 'Mercure', 'Vénus', 'Mars'],
    ['Quelle planète est surnommée la planète rouge ?', 'Mars', 'Jupiter', 'Saturne'],
    ['Quel est le symbole chimique de l’or ?', 'Au', 'Ag', 'Fe'],
    ['Quelle est la formule chimique de l’eau ?', 'H2O', 'CO2', 'O2'],
    ['Combien de pays africains sont membres de l’ONU ?', '54', '48', '60'],
    ['Qui a écrit « Les Misérables » ?', 'Victor Hugo', 'Émile Zola', 'Molière'],
    ['Qui a peint la Joconde ?', 'Léonard de Vinci', 'Michel-Ange', 'Raphaël'],
    ['Qui fut le premier homme à marcher sur la Lune ?', 'Neil Armstrong', 'Buzz Aldrin', 'Youri Gagarine'],
    ['Qui fut le premier homme dans l’espace ?', 'Youri Gagarine', 'Neil Armstrong', 'Alan Shepard'],
    ['En quelle année le mur de Berlin est-il tombé ?', '1989', '1991', '1985'],
    ['En quelle année s’est terminée la Seconde Guerre mondiale ?', '1945', '1944', '1950'],
    ['En quelle année a commencé la Première Guerre mondiale ?', '1914', '1918', '1939'],
    ['En quelle année a eu lieu la Révolution française ?', '1789', '1799', '1848'],
    ['Dans quel pays se trouve le Machu Picchu ?', 'Le Pérou', 'Le Mexique', 'La Bolivie'],
    ['Dans quel pays se trouvent les pyramides de Gizeh ?', 'L’Égypte', 'Le Soudan', 'La Libye'],
    ['En quelle année la tour Eiffel a-t-elle été inaugurée ?', '1889', '1900', '1850'],
    ['Quel est le plus grand pays du monde par la superficie ?', 'La Russie', 'Le Canada', 'La Chine'],
    ['Quel est le plus petit pays du monde ?', 'Le Vatican', 'Monaco', 'Saint-Marin'],
    ['Quelle est la capitale du Brésil ?', 'Brasilia', 'Rio de Janeiro', 'São Paulo'],
    ['Quelle est la capitale de l’Australie ?', 'Canberra', 'Sydney', 'Melbourne'],
    ['Quelle est la capitale du Canada ?', 'Ottawa', 'Toronto', 'Montréal'],
    ['Quelle est la capitale de la Turquie ?', 'Ankara', 'Istanbul', 'Izmir'],
    ['Quelle est la capitale du Maroc ?', 'Rabat', 'Casablanca', 'Marrakech'],
    ['Quelle est la capitale du Mali ?', 'Bamako', 'Gao', 'Ségou'],
    ['Quelle ville est la capitale politique de la Côte d’Ivoire ?', 'Yamoussoukro', 'Abidjan', 'Bouaké'],
    ['Quelle est la capitale du Nigeria ?', 'Abuja', 'Lagos', 'Kano'],
    ['Quelle est la capitale du Ghana ?', 'Accra', 'Kumasi', 'Tamale'],
    ['Quelle est la capitale du Kenya ?', 'Nairobi', 'Mombasa', 'Kisumu'],
    ['Quelle langue compte le plus de locuteurs natifs dans le monde ?', 'Le mandarin', 'L’anglais', 'L’espagnol'],
    ['Qui a découvert la pénicilline ?', 'Alexander Fleming', 'Louis Pasteur', 'Marie Curie'],
    ['Qui a formulé la théorie de la relativité ?', 'Albert Einstein', 'Isaac Newton', 'Galilée'],
    ['Quel savant est associé à la loi de la gravitation universelle ?', 'Isaac Newton', 'Albert Einstein', 'Galilée'],
    ['Qui a reçu deux prix Nobel scientifiques dans deux disciplines différentes ?', 'Marie Curie', 'Rosalind Franklin', 'Ada Lovelace'],
    ['Combien d’os compte le squelette d’un adulte ?', '206', '150', '300'],
    ['Quel gaz les plantes absorbent-elles pour la photosynthèse ?', 'Le dioxyde de carbone', 'L’oxygène', 'L’hélium'],
    ['Quel est le plus grand désert chaud du monde ?', 'Le Sahara', 'Le Gobi', 'Le Kalahari'],
    ['Quel est le plus grand animal terrestre ?', 'L’éléphant d’Afrique', 'La girafe', 'Le rhinocéros'],
    ['Quel est l’animal terrestre le plus rapide ?', 'Le guépard', 'Le lion', 'L’antilope'],
    ['Quelle est approximativement la vitesse de la lumière ?', '300 000 km/s', '30 000 km/s', '3 000 000 km/s'],
    ['Quelle mer sépare l’Europe de l’Afrique ?', 'La Méditerranée', 'La mer Rouge', 'La mer Noire'],
    ['Quel canal relie la Méditerranée à la mer Rouge ?', 'Le canal de Suez', 'Le canal de Panama', 'Le canal du Midi'],
    ['Dans quel pays se trouve le Taj Mahal ?', 'L’Inde', 'Le Pakistan', 'Le Bangladesh'],
    ['Dans quel pays se trouve la Grande Muraille ?', 'La Chine', 'Le Japon', 'La Mongolie'],
    ['Dans quelle ville se trouve le Colisée ?', 'Rome', 'Athènes', 'Madrid'],
    ['Quelle est la monnaie du Japon ?', 'Le yen', 'Le won', 'Le yuan'],
    ['Dans quelle ville se trouve le siège de l’UNESCO ?', 'Paris', 'Genève', 'New York'],
    ['Qui a écrit « Roméo et Juliette » ?', 'William Shakespeare', 'Molière', 'Dante'],
    ['Qui a inventé l’imprimerie à caractères mobiles en Europe ?', 'Johannes Gutenberg', 'Christophe Colomb', 'Léonard de Vinci'],
    ['En quelle année Christophe Colomb a-t-il atteint l’Amérique ?', '1492', '1392', '1592'],
    ['Quel pays a offert la statue de la Liberté aux États-Unis ?', 'La France', 'Le Royaume-Uni', 'L’Espagne']
  ],
  religion: [
    ['Combien y a-t-il de piliers dans l’islam ?', '5', '6', '4'],
    ['Comment s’appelle le livre sacré de l’islam ?', 'Le Coran', 'La Torah', 'L’Évangile'],
    ['Quel mois du calendrier musulman est celui du jeûne ?', 'Ramadan', 'Mouharram', 'Chaabane'],
    ['Combien de sourates compte le Coran ?', '114', '99', '120'],
    ['Combien de prières quotidiennes sont obligatoires en islam ?', '5', '3', '7'],
    ['Vers quelle ville les musulmans se rendent-ils en pèlerinage (Hajj) ?', 'La Mecque', 'Médine', 'Jérusalem'],
    ['Quel est le nom du grand pèlerinage à La Mecque ?', 'Le Hajj', 'L’Omra', 'La Zakat'],
    ['Quel mois du calendrier hégirien est celui du pèlerinage ?', 'Dhou al-Hijja', 'Mouharram', 'Rajab'],
    ['Comment appelle-t-on l’aumône légale obligatoire en islam ?', 'La Zakat', 'La Sadaqa', 'Le Hajj'],
    ['Combien de fois le pèlerin fait-il le tour de la Kaaba lors du tawaf ?', '7', '5', '3'],
    ['Dans quelle ville se trouve la tombe du Prophète Muhammad ?', 'Médine', 'La Mecque', 'Jérusalem'],
    ['Que commémore le début du calendrier hégirien ?', 'L’émigration du Prophète vers Médine', 'La naissance du Prophète', 'La prise de La Mecque'],
    ['En quelle année de l’ère chrétienne commence le calendrier hégirien ?', '622', '570', '632'],
    ['Comment s’appelle la prière collective du vendredi ?', 'La Joumou’a', 'Les Tarawih', 'Le Tahajjud'],
    ['Comment s’appelle l’appel à la prière ?', 'L’adhan', 'Le hadith', 'La sunna'],
    ['Quelle fête célèbre la naissance du Prophète (Gamou ou Maouloud) ?', 'Le Mawlid', 'La Tabaski', 'La Korité'],
    ['Quel mois suit le Ramadan dans le calendrier hégirien ?', 'Chawwal', 'Chaabane', 'Dhou al-Hijja'],
    ['Combien de jours dure le mois de Ramadan ?', '29 ou 30 jours', '28 jours', '40 jours'],
    ['Comment s’appelle la Nuit du Destin, très sainte, pendant le Ramadan ?', 'Laylat al-Qadr', 'Laylat al-Miraj', 'Achoura'],
    ['Comment appelle-t-on l’Achoura au Sénégal ?', 'La Tamkharit', 'La Korité', 'Le Gamou'],
    ['Que signifie « Bismillah » ?', 'Au nom de Dieu', 'Dieu est grand', 'Louange à Dieu'],
    ['Que signifie « Alhamdulillah » ?', 'Louange à Dieu', 'Au nom de Dieu', 'Si Dieu le veut'],
    ['Que signifie « Inchallah » ?', 'Si Dieu le veut', 'Que Dieu te bénisse', 'Au nom de Dieu'],
    ['Que signifie « Allahou akbar » ?', 'Dieu est le plus grand', 'Dieu est miséricordieux', 'Dieu est unique'],
    ['Quel marabout est associé à Kaolack, à Médina Baye et à la Fayda tidjane ?', 'Cheikh Ibrahima Niasse', 'Cheikh Ahmadou Bamba', 'El Hadj Malick Sy'],
    ['Qui a fondé la voie baye fall au sein du mouridisme ?', 'Cheikh Ibra Fall', 'Cheikh Anta Mbacké', 'Cheikh Saad Bouh'],
    ['Quelle confrérie a été fondée à Yoff par Seydina Limamou Laye ?', 'Les Layènes', 'Les Mourides', 'Les Tidjanes'],
    ['Dans quel pays Cheikh Ahmadou Bamba a-t-il été exilé de 1895 à 1902 ?', 'Le Gabon', 'La Mauritanie', 'Le Mali'],
    ['Quel surnom porte Cheikh Ahmadou Bamba ?', 'Serigne Touba', 'Baye Niasse', 'Maodo'],
    ['Que commémore le Grand Magal de Touba ?', 'Le départ en exil de Cheikh Ahmadou Bamba', 'La naissance du Prophète', 'La fin du Ramadan'],
    ['Quel pèlerinage catholique annuel a lieu à Popenguine ?', 'Le pèlerinage marial', 'Le Magal', 'Le Gamou'],
    ['Quel pape a visité le Sénégal en 1992 ?', 'Jean-Paul II', 'Benoît XVI', 'François'],
    ['Qui fut le premier cardinal sénégalais ?', 'Hyacinthe Thiandoum', 'Théodore-Adrien Sarr', 'Benjamin Ndiaye'],
    ['Quelle cathédrale est le siège de l’archevêque de Dakar ?', 'La cathédrale du Souvenir africain', 'La cathédrale Notre-Dame', 'La basilique Saint-Pierre'],
    ['Quel est le premier livre de la Bible ?', 'La Genèse', 'L’Exode', 'Les Psaumes'],
    ['Combien d’apôtres Jésus a-t-il choisis ?', '12', '10', '7'],
    ['Dans quelle ville les Évangiles situent-ils la naissance de Jésus ?', 'Bethléem', 'Nazareth', 'Jérusalem'],
    ['Quel jour fête-t-on Noël en général ?', 'Le 25 décembre', 'Le 6 janvier', 'Le 1er janvier'],
    ['Qui a reçu les Dix Commandements sur le mont Sinaï ?', 'Moïse', 'Abraham', 'David'],
    ['Qui a construit l’arche pour survivre au déluge ?', 'Noé', 'Moïse', 'Jonas'],
    ['Quel apôtre a trahi Jésus ?', 'Judas', 'Pierre', 'Thomas'],
    ['Quelle fête chrétienne célèbre la résurrection de Jésus ?', 'Pâques', 'La Pentecôte', 'L’Épiphanie'],
    ['Combien d’évangiles compte le Nouveau Testament ?', '4', '3', '5'],
    ['Comment s’appelle le livre sacré du judaïsme (les cinq premiers livres) ?', 'La Torah', 'Le Coran', 'Les Védas'],
    ['Comment appelle-t-on le jour de repos dans le judaïsme ?', 'Le Shabbat', 'Yom Kippour', 'Pessah'],
    ['Quel est le livre sacré le plus ancien de l’hindouisme ?', 'Les Védas', 'Le Tripitaka', 'Le Guru Granth'],
    ['Qui est le fondateur du bouddhisme ?', 'Siddhartha Gautama', 'Confucius', 'Lao Tseu'],
    ['Quelle est la religion qui compte le plus de fidèles dans le monde ?', 'Le christianisme', 'L’islam', 'L’hindouisme'],
    ['Quelle ville est sainte pour les juifs, les chrétiens et les musulmans ?', 'Jérusalem', 'Rome', 'Istanbul'],
    ['Dans quelle ville se déroule le Gamou de la Tidjaniyya au Sénégal ?', 'Tivaouane', 'Touba', 'Mbour'],
    ['Que signifie le mot « sadaqa » ?', 'Une aumône volontaire', 'Un pèlerinage', 'Une prière du vendredi'],
    ['Comment appelle-t-on la prière de nuit surérogatoire du Ramadan ?', 'Les Tarawih', 'La Joumou’a', 'La Zakat'],
    ['Que signifie le mot « amen » ?', 'Ainsi soit-il', 'Louange', 'Pardon']
  ],
  travail: [
    ['Quelle journée célèbre-t-on le 1er mai ?', 'La fête du Travail', 'La journée de la femme', 'La journée de l’environnement'],
    ['Que signifie CV ?', 'Curriculum vitae', 'Compte vérifié', 'Carte de visite'],
    ['Que signifie CDI ?', 'Contrat à durée indéterminée', 'Contrat de développement individuel', 'Certificat de droit interne'],
    ['Que signifie CDD ?', 'Contrat à durée déterminée', 'Contrat de droit divers', 'Certificat de dépôt direct'],
    ['Que signifie RH dans une entreprise ?', 'Ressources humaines', 'Relations hiérarchiques', 'Rapport hebdomadaire'],
    ['Que signifie PME ?', 'Petite et moyenne entreprise', 'Pôle des métiers émergents', 'Programme minimum d’emploi'],
    ['Que signifie SARL ?', 'Société à responsabilité limitée', 'Société d’aide au revenu local', 'Syndicat des artisans et revendeurs locaux'],
    ['Que signifie SA pour une société ?', 'Société anonyme', 'Société associée', 'Service administratif'],
    ['Que signifie NINEA au Sénégal ?', 'Numéro d’identification national des entreprises et associations', 'Numéro d’inscription nationale des employés actifs', 'Niveau d’indice national des entreprises agréées'],
    ['Que signifie IPRES au Sénégal ?', 'Institution de prévoyance retraite du Sénégal', 'Institut public de recherche économique du Sénégal', 'Impôt sur le revenu des entreprises sénégalaises'],
    ['Que signifie SMIG ?', 'Salaire minimum interprofessionnel garanti', 'Service minimum d’intérêt général', 'Statut moyen des indépendants et gérants'],
    ['Que signifie ANSD au Sénégal ?', 'Agence nationale de la statistique et de la démographie', 'Association nationale des services de distribution', 'Autorité nationale de sécurité et de défense'],
    ['Quel organisme sénégalais finance les jeunes et les femmes entrepreneurs ?', 'La DER/FJ', 'L’ANSD', 'La BCEAO'],
    ['Que signifie OHADA ?', 'Organisation pour l’harmonisation en Afrique du droit des affaires', 'Office haut-africain des activités agricoles', 'Organisation humanitaire pour l’aide au développement africain'],
    ['Quel est le taux normal de TVA au Sénégal ?', '18 %', '10 %', '20 %'],
    ['Que signifie TVA ?', 'Taxe sur la valeur ajoutée', 'Taxe de vente annuelle', 'Taux de valeur actuelle'],
    ['Combien d’heures par semaine dure la durée légale du travail au Sénégal ?', '40 heures', '35 heures', '48 heures'],
    ['Que désigne un travailleur « freelance » ?', 'Un travailleur indépendant', 'Un salarié à temps plein', 'Un stagiaire'],
    ['Que signifie ROI ?', 'Retour sur investissement', 'Registre officiel des impôts', 'Réseau d’orientation interne'],
    ['Que signifie KPI ?', 'Indicateur clé de performance', 'Kit de promotion interne', 'Contrat de prestation individuel'],
    ['Que signifie CEO ?', 'Directeur général', 'Directeur financier', 'Directeur technique'],
    ['Que signifie CFO ?', 'Directeur financier', 'Directeur général', 'Directeur commercial'],
    ['Que signifie CTO ?', 'Directeur technique', 'Directeur financier', 'Directeur des ressources humaines'],
    ['Que signifie PDG ?', 'Président-directeur général', 'Premier directeur de gestion', 'Poste de direction générale'],
    ['À quoi sert un réseau professionnel comme LinkedIn ?', 'À se connecter à des professionnels et à des offres', 'À jouer en ligne', 'À partager des photos de vacances'],
    ['Quel document formalise la relation entre un employeur et un salarié ?', 'Le contrat de travail', 'La facture', 'Le reçu'],
    ['Quel document récapitule le salaire mensuel d’un salarié ?', 'Le bulletin de paie', 'Le devis', 'La quittance de loyer'],
    ['Que désigne le chiffre d’affaires ?', 'Le total des ventes sur une période', 'Le bénéfice net', 'Le capital de départ'],
    ['Quel salaire est calculé avant les cotisations ?', 'Le salaire brut', 'Le salaire net', 'Le salaire médian'],
    ['Que désigne le télétravail ?', 'Travailler à distance', 'Travailler de nuit', 'Travailler à temps partiel'],
    ['Que signifie le « networking » ?', 'Le réseautage professionnel', 'Le travail en équipe', 'L’entretien d’embauche'],
    ['Quel document accompagne généralement un CV ?', 'La lettre de motivation', 'La lettre de démission', 'La facture'],
    ['Que désigne une reconversion professionnelle ?', 'Changer de métier', 'Obtenir une promotion', 'Être licencié'],
    ['Quel secteur économique regroupe l’agriculture et la pêche ?', 'Le secteur primaire', 'Le secteur secondaire', 'Le secteur tertiaire'],
    ['Quel secteur économique regroupe les services ?', 'Le secteur tertiaire', 'Le secteur primaire', 'Le secteur secondaire'],
    ['Que désigne le « burn-out » ?', 'L’épuisement professionnel', 'Un licenciement', 'Une promotion'],
    ['Que désigne l’« onboarding » ?', 'L’intégration d’un nouvel employé', 'Le départ à la retraite', 'L’évaluation annuelle'],
    ['Que signifie « deadline » ?', 'La date limite', 'La pause', 'La réunion'],
    ['Qu’est-ce qu’un mentor ?', 'Une personne expérimentée qui guide', 'Un concurrent', 'Un client'],
    ['Qu’est-ce qu’un « pitch » en entrepreneuriat ?', 'Une présentation courte d’un projet', 'Un contrat de vente', 'Un bilan comptable'],
    ['Qu’est-ce qu’un business plan ?', 'Un plan d’affaires', 'Une facture', 'Un bilan annuel'],
    ['Que défend un syndicat ?', 'Les droits des travailleurs', 'Les actionnaires', 'Les clients'],
    ['Que contient le portfolio d’un créatif ?', 'Un dossier de ses réalisations', 'Son compte bancaire', 'Son assurance'],
    ['Que désigne le mot « brainstorming » ?', 'Une séance de recherche d’idées en groupe', 'Un entretien individuel', 'Un rapport écrit'],
    ['Que désigne le « SaaS » en entreprise ?', 'Un logiciel proposé sous forme de service en ligne', 'Un contrat de travail', 'Un statut juridique'],
    ['À quoi sert une période d’essai ?', 'À évaluer la collaboration avant l’engagement définitif', 'À payer des impôts', 'À prendre des congés'],
    ['Qu’est-ce qu’un stage ?', 'Une période de formation en entreprise', 'Un contrat à vie', 'Un emprunt bancaire'],
    ['Que désigne un « recruteur » ?', 'Une personne qui sélectionne des candidats', 'Un contrôleur fiscal', 'Un syndicaliste'],
    ['Que signifie « salaire net » ?', 'Ce que le salarié perçoit après cotisations', 'Le salaire avant impôts et cotisations', 'La prime annuelle'],
    ['Quel est le but d’une cotisation retraite ?', 'Financer la pension future du travailleur', 'Payer l’assurance auto', 'Rembourser un prêt étudiant'],
    ['Qu’est-ce qu’un entrepreneur ?', 'Une personne qui crée et dirige une activité', 'Un employé de banque uniquement', 'Un fonctionnaire uniquement'],
    ['Qu’est-ce qu’un indépendant ?', 'Quelqu’un qui travaille pour son propre compte', 'Un salarié du public', 'Un stagiaire non rémunéré']
  ],
  etudes: [
    ['Que signifie BAC ?', 'Baccalauréat', 'Brevet d’aptitude commerciale', 'Bourse d’aide aux cadres'],
    ['Que signifie BFEM au Sénégal ?', 'Brevet de fin d’études moyennes', 'Bourse fédérale d’études mixtes', 'Baccalauréat de fin d’études moyennes'],
    ['Que signifie CFEE au Sénégal ?', 'Certificat de fin d’études élémentaires', 'Certificat fédéral d’études économiques', 'Concours de fin d’études d’entreprise'],
    ['Quelle est la plus ancienne université du Sénégal ?', 'L’UCAD de Dakar', 'L’UGB de Saint-Louis', 'L’UASZ de Ziguinchor'],
    ['Que signifie UCAD ?', 'Université Cheikh Anta Diop', 'Université centrale de l’Afrique de Dakar', 'Union des campus africains de Dakar'],
    ['Dans quelle ville se trouve l’Université Gaston Berger (UGB) ?', 'Saint-Louis', 'Thiès', 'Ziguinchor'],
    ['Dans quelle ville se trouve l’Université Assane Seck (UASZ) ?', 'Ziguinchor', 'Kolda', 'Kaolack'],
    ['Dans quelle ville se trouve l’Université Iba Der Thiam (UIDT) ?', 'Thiès', 'Diourbel', 'Louga'],
    ['Que signifie LMD ?', 'Licence-Master-Doctorat', 'Lettres-Mathématiques-Droit', 'Licence-Maîtrise-Diplôme'],
    ['Combien d’années dure une licence dans le système LMD ?', '3 ans', '2 ans', '5 ans'],
    ['Combien d’années dure un master dans le système LMD ?', '2 ans', '1 an', '3 ans'],
    ['Quel diplôme vient après le master ?', 'Le doctorat', 'La licence', 'Le BTS'],
    ['Que signifie BTS ?', 'Brevet de technicien supérieur', 'Brevet de technologie spécialisée', 'Bachelor technique et scientifique'],
    ['Que signifie DUT ?', 'Diplôme universitaire de technologie', 'Diplôme unique de travail', 'Diplôme d’utilité terrain'],
    ['Que signifie MOOC ?', 'Cours en ligne ouvert et massif', 'Module d’orientation ouvert et commun', 'Master en organisation et conduite'],
    ['Quel programme européen favorise la mobilité des étudiants ?', 'Erasmus+', 'Fulbright', 'Chevening'],
    ['Quel pays propose les bourses Chevening ?', 'Le Royaume-Uni', 'Les États-Unis', 'Le Canada'],
    ['Quel programme de bourses d’excellence français porte le nom d’une tour parisienne ?', 'Eiffel', 'Montparnasse', 'Défense'],
    ['Quel test évalue le niveau d’anglais ?', 'TOEFL', 'DELF', 'DELE'],
    ['Quel diplôme certifie le niveau de français ?', 'DELF', 'TOEFL', 'IELTS'],
    ['Combien de niveaux compte le Cadre européen commun de référence pour les langues ?', '6', '4', '5'],
    ['Quel est le niveau le plus avancé du CECRL ?', 'C2', 'A1', 'B2'],
    ['Que signifie le mot « plagiat » ?', 'Copier un travail sans citer la source', 'Corriger une copie', 'Traduire un texte'],
    ['Comment appelle-t-on la liste des sources d’un travail ?', 'La bibliographie', 'L’index', 'Le glossaire'],
    ['Quel concours récompense les meilleurs élèves du Sénégal ?', 'Le Concours général', 'Le BFEM', 'Le CFEE'],
    ['Qui a créé la pédagogie qui porte son nom et met l’enfant en autonomie ?', 'Maria Montessori', 'Jean Piaget', 'Célestin Freinet'],
    ['Quel ministre a instauré l’école gratuite et obligatoire en France dans les années 1880 ?', 'Jules Ferry', 'Napoléon Bonaparte', 'Victor Hugo'],
    ['Combien de minutes dure un cycle Pomodoro classique ?', '25 minutes', '45 minutes', '60 minutes'],
    ['Combien de crédits ECTS correspondent à une licence ?', '180', '120', '240'],
    ['Combien de crédits ECTS correspondent à un master après la licence ?', '120', '60', '180'],
    ['Quel outil de Google recherche des articles scientifiques ?', 'Google Scholar', 'Google Maps', 'Google Lens'],
    ['Que signifie DOI pour un article scientifique ?', 'Identifiant d’objet numérique', 'Diplôme d’orientation internationale', 'Dossier d’origine interne'],
    ['En quoi consiste une formation en alternance ?', 'Alterner périodes de cours et périodes en entreprise', 'Étudier à l’étranger', 'Redoubler une année'],
    ['Que signifie redoubler une classe ?', 'Refaire la même année scolaire', 'Passer à la classe supérieure', 'Changer d’école'],
    ['Dans un triangle rectangle, que vaut le carré de l’hypoténuse ?', 'La somme des carrés des deux autres côtés', 'Le produit des deux autres côtés', 'La somme des deux autres côtés'],
    ['Quelle est la valeur approchée de π ?', '3,14', '2,71', '1,62'],
    ['Combien font 12 × 12 ?', '144', '124', '132'],
    ['Quelle est la racine carrée de 144 ?', '12', '14', '11'],
    ['Qui a écrit « Discours de la méthode » ?', 'René Descartes', 'Voltaire', 'Jean-Jacques Rousseau'],
    ['Combien de lettres compte l’alphabet français ?', '26', '24', '28'],
    ['Combien d’années dure l’école élémentaire au Sénégal ?', '6 ans', '5 ans', '4 ans'],
    ['Combien d’années dure le cycle moyen (collège) au Sénégal ?', '4 ans', '3 ans', '5 ans'],
    ['Combien d’années dure le lycée au Sénégal ?', '3 ans', '2 ans', '4 ans'],
    ['Que signifie ESP à l’UCAD ?', 'École supérieure polytechnique', 'École sénégalaise de physique', 'École spéciale de pédagogie'],
    ['Où se déroulent les cours magistraux à l’université ?', 'Dans un amphithéâtre', 'Dans un réfectoire', 'Dans un préau'],
    ['Que désigne un mémoire à l’université ?', 'Un travail de recherche rédigé en fin de cursus', 'Un examen oral de langue', 'Une bourse d’études'],
    ['Que désigne une thèse ?', 'Le travail de recherche menant au doctorat', 'Un cours de philosophie', 'Un test d’entrée'],
    ['Quelle matière étudie les êtres vivants ?', 'La biologie', 'La géologie', 'La chimie'],
    ['Quelle matière étudie les événements du passé ?', 'L’histoire', 'La géographie', 'L’économie'],
    ['Quelle technique de révision consiste à se tester sans regarder le cours ?', 'Le rappel actif', 'La relecture passive', 'Le surlignage'],
    ['Quelle plateforme éducative gratuite a été créée par Salman Khan ?', 'Khan Academy', 'Coursera', 'Duolingo'],
    ['Quel est le rôle d’un tuteur ou d’un répétiteur ?', 'Aider un élève dans son apprentissage', 'Surveiller les examens', 'Gérer le budget de l’école'],
    ['Que désigne un campus universitaire ?', 'L’ensemble des bâtiments et espaces d’une université', 'Un examen oral', 'Une bourse d’études']
  ],
  sport: [
    ['Combien de joueurs une équipe de football aligne-t-elle sur le terrain ?', '11', '9', '10'],
    ['Combien de minutes dure un match de football (hors prolongation) ?', '90', '80', '100'],
    ['Où s’est déroulée la Coupe du monde de football 2022 ?', 'Au Qatar', 'En Russie', 'Au Brésil'],
    ['Quelle équipe a gagné la Coupe du monde de football 2022 ?', 'L’Argentine', 'La France', 'La Croatie'],
    ['Quelle équipe a gagné la Coupe du monde de football 2018 ?', 'La France', 'La Croatie', 'La Belgique'],
    ['Quel pays a remporté le plus de Coupes du monde masculines ?', 'Le Brésil', 'L’Allemagne', 'L’Italie'],
    ['En quelle année a eu lieu la première Coupe du monde de football ?', '1930', '1950', '1900'],
    ['Qui a remporté la CAN jouée en 2022 au Cameroun ?', 'Le Sénégal', 'L’Égypte', 'Le Cameroun'],
    ['Qui entraînait le Sénégal lors de la CAN remportée en 2022 ?', 'Aliou Cissé', 'Claude Le Roy', 'Amara Traoré'],
    ['Quel joueur a marqué le tir au but décisif en finale de la CAN 2021 pour le Sénégal ?', 'Sadio Mané', 'Idrissa Gana Gueye', 'Kalidou Koulibaly'],
    ['Qui a remporté la CAN 2023 jouée en 2024 ?', 'La Côte d’Ivoire', 'Le Nigeria', 'La RD Congo'],
    ['Quelle équipe africaine a atteint les demi-finales de la Coupe du monde 2022 ?', 'Le Maroc', 'Le Sénégal', 'Le Ghana'],
    ['Quel pays a accueilli la CAN 2025 ?', 'Le Maroc', 'L’Égypte', 'La Côte d’Ivoire'],
    ['Qui a remporté le Ballon d’or africain en 2019 et en 2022 ?', 'Sadio Mané', 'Mohamed Salah', 'Riyad Mahrez'],
    ['Quel Africain a remporté le Ballon d’or en 1995 ?', 'George Weah', 'Samuel Eto’o', 'Didier Drogba'],
    ['Quel footballeur détient le plus de Ballons d’or ?', 'Lionel Messi', 'Cristiano Ronaldo', 'Michel Platini'],
    ['Quel club a remporté le plus de Ligues des champions ?', 'Le Real Madrid', 'L’AC Milan', 'Liverpool'],
    ['Comment appelle-t-on la position illégale d’un attaquant plus proche du but que le dernier défenseur ?', 'Hors-jeu', 'Penalty', 'Corner'],
    ['Quel pays a codifié le football moderne ?', 'L’Angleterre', 'Le Brésil', 'L’Espagne'],
    ['Comment s’appelle le stade inauguré à Diamniadio en 2022 ?', 'Stade Abdoulaye Wade', 'Stade Demba Diop', 'Stade Iba Mar Diop'],
    ['Quelle ville a accueilli les premiers Jeux olympiques modernes en 1896 ?', 'Athènes', 'Paris', 'Londres'],
    ['Où se sont déroulés les Jeux olympiques d’été de 2024 ?', 'Paris', 'Los Angeles', 'Tokyo'],
    ['Quelle ville accueille les Jeux olympiques de la jeunesse de 2026 ?', 'Dakar', 'Lausanne', 'Buenos Aires'],
    ['Combien d’anneaux compte le symbole olympique ?', '5', '4', '6'],
    ['Combien de joueurs une équipe de basket aligne-t-elle sur le terrain ?', '5', '6', '7'],
    ['Avec quelle équipe Michael Jordan a-t-il remporté six titres NBA ?', 'Les Chicago Bulls', 'Les Lakers', 'Les Celtics'],
    ['Quel basketteur sénégalais a joué en NBA ?', 'Gorgui Dieng', 'Dikembe Mutombo', 'Hakeem Olajuwon'],
    ['Combien de joueurs une équipe de volley-ball aligne-t-elle sur le terrain ?', '6', '5', '7'],
    ['Combien de sets faut-il gagner pour remporter un match masculin du Grand Chelem en tennis ?', '3', '2', '5'],
    ['Quel tournoi du Grand Chelem se joue sur terre battue à Paris ?', 'Roland-Garros', 'Wimbledon', 'L’US Open'],
    ['Sur quelle surface se joue Wimbledon ?', 'Le gazon', 'La terre battue', 'Le dur'],
    ['Combien de fois Rafael Nadal a-t-il remporté Roland-Garros ?', '14', '10', '12'],
    ['Quel boxeur était surnommé The Greatest ?', 'Muhammad Ali', 'Mike Tyson', 'Floyd Mayweather'],
    ['Combien de rounds compte un combat de championnat du monde de boxe professionnelle ?', '12', '10', '15'],
    ['Quel est le record du monde d’Usain Bolt au 100 mètres ?', '9,58 s', '9,69 s', '9,48 s'],
    ['Quelle est la distance d’un marathon ?', '42,195 km', '40 km', '45 km'],
    ['De quelle couleur est le maillot du leader du Tour de France ?', 'Jaune', 'Vert', 'Blanc'],
    ['Quel sport se joue avec un volant ?', 'Le badminton', 'Le squash', 'Le tennis de table'],
    ['Combien de joueurs compte une équipe de rugby à XV ?', '15', '13', '11'],
    ['Quelle équipe a remporté la Coupe du monde de rugby 2023 ?', 'L’Afrique du Sud', 'La Nouvelle-Zélande', 'La France'],
    ['Quel lutteur sénégalais est surnommé le Roi des arènes ?', 'Yékini', 'Modou Lô', 'Balla Gaye 2'],
    ['Quelle discipline sénégalaise de lutte autorise les coups de poing en plus des prises ?', 'La lutte avec frappe', 'La lutte gréco-romaine', 'La lutte libre'],
    ['Quel sport se pratique sur un green ?', 'Le golf', 'Le cricket', 'Le hockey'],
    ['Combien de trous compte un parcours complet de golf ?', '18', '9', '12'],
    ['Quel sport est pratiqué par Serena Williams ?', 'Le tennis', 'Le golf', 'L’athlétisme'],
    ['Quelle discipline athlétique consiste à franchir une barre avec une perche ?', 'Le saut à la perche', 'Le lancer du javelot', 'Le saut en longueur'],
    ['Combien de joueurs une équipe de handball aligne-t-elle sur le terrain ?', '7', '6', '11'],
    ['Combien de points vaut un panier derrière la ligne à trois points au basket ?', '3', '2', '4'],
    ['Quelle équipe de football porte le surnom de Lions de la Teranga ?', 'Le Sénégal', 'Le Cameroun', 'Le Maroc'],
    ['Quel est le surnom de l’équipe nationale de football du Maroc ?', 'Les Lions de l’Atlas', 'Les Aigles de Carthage', 'Les Pharaons'],
    ['Quel est le surnom de l’équipe nationale de football d’Égypte ?', 'Les Pharaons', 'Les Éléphants', 'Les Super Eagles'],
    ['Quel est le surnom de l’équipe nationale de football de Côte d’Ivoire ?', 'Les Éléphants', 'Les Lions indomptables', 'Les Étalons'],
    ['Quelle couleur de carton exclut un joueur du match ?', 'Rouge', 'Jaune', 'Vert'],
    ['Combien de joueurs compte une équipe de cricket sur le terrain ?', '11', '9', '15']
  ],
  gaming: [
    ['Qui a créé le personnage de Mario ?', 'Shigeru Miyamoto', 'Hideo Kojima', 'Satoru Iwata'],
    ['Quel est le nom du héros de la série The Legend of Zelda ?', 'Link', 'Zelda', 'Ganon'],
    ['Quel studio a créé la série GTA ?', 'Rockstar Games', 'Ubisoft', 'Electronic Arts'],
    ['Quelle ville fictive sert de décor à GTA V ?', 'Los Santos', 'Vice City', 'Liberty City'],
    ['Quel jeu de blocs a été créé par Markus Persson, dit Notch ?', 'Minecraft', 'Roblox', 'Terraria'],
    ['Comment s’appelle la créature verte qui explose dans Minecraft ?', 'Le creeper', 'L’enderman', 'Le zombie'],
    ['Comment s’appelle la dimension de feu de Minecraft ?', 'Le Nether', 'L’End', 'L’Overworld'],
    ['Quel jeu battle royale est édité par Epic Games ?', 'Fortnite', 'Minecraft', 'Roblox'],
    ['Quelle est la monnaie virtuelle de Fortnite ?', 'Les V-Bucks', 'Les Robux', 'Les Gems'],
    ['Quelle est la monnaie virtuelle de Roblox ?', 'Les Robux', 'Les V-Bucks', 'Les Coins'],
    ['Quelle entreprise fabrique la PlayStation ?', 'Sony', 'Microsoft', 'Nintendo'],
    ['Quelle entreprise fabrique la Xbox ?', 'Microsoft', 'Sony', 'Sega'],
    ['Quelle console Nintendo est sortie en 2017 ?', 'La Switch', 'La Wii U', 'La 3DS'],
    ['Quelle console portable de Nintendo a accueilli Pokémon en 1996 ?', 'La Game Boy', 'La DS', 'La PSP'],
    ['Quel jeu d’Atari de 1972 simule du tennis de table ?', 'Pong', 'Tetris', 'Space Invaders'],
    ['Quel jeu de puzzle utilise des tétrominos ?', 'Tetris', 'Snake', 'Pong'],
    ['Quel jeu de combat oppose notamment Ryu et Ken ?', 'Street Fighter', 'Tekken', 'Mortal Kombat'],
    ['Quelle série met en scène le Master Chief ?', 'Halo', 'Gears of War', 'Destiny'],
    ['Quel est le métier de Lara Croft ?', 'Archéologue', 'Détective', 'Soldat'],
    ['Dans quelle série incarne-t-on Kratos ?', 'God of War', 'Dark Souls', 'Devil May Cry'],
    ['Quel est le but des imposteurs dans Among Us ?', 'Saboter et éliminer l’équipage', 'Construire une base', 'Gagner une course'],
    ['Quel MOBA est édité par Riot Games ?', 'League of Legends', 'Dota 2', 'Smite'],
    ['Quel jeu de tir tactique a été lancé par Riot Games en 2020 ?', 'Valorant', 'Overwatch', 'Apex Legends'],
    ['Dans quel jeu trouve-t-on des cartes comme Dust2 ?', 'Counter-Strike', 'Call of Duty', 'Halo'],
    ['Quelle plateforme de Valve vend des jeux PC ?', 'Steam', 'Origin', 'Uplay'],
    ['Que signifie RPG dans le jeu vidéo ?', 'Jeu de rôle (Role-Playing Game)', 'Jeu de course (Racing Play Game)', 'Jeu de tir (Rapid Play Game)'],
    ['Que signifie NPC ?', 'Personnage non joueur', 'Nouveau profil de compte', 'Niveau de pouvoir critique'],
    ['Que signifie PvP ?', 'Joueur contre joueur', 'Partie en ville payante', 'Pause virtuelle de partie'],
    ['Que signifie GG à la fin d’une partie ?', 'Good game', 'Get going', 'Great goal'],
    ['Que signifie AFK ?', 'Away from keyboard (loin du clavier)', 'All for kills', 'Always fast killer'],
    ['Que désigne le « lag » dans un jeu en ligne ?', 'Un retard de réaction dû à la latence', 'Un bonus de score', 'Une mise à jour'],
    ['Quel jeu mobile battle royale est développé par Garena ?', 'Free Fire', 'PUBG Mobile', 'Call of Duty Mobile'],
    ['Quel éditeur est derrière Clash of Clans ?', 'Supercell', 'Garena', 'Zynga'],
    ['Quel jeu de 2016 a popularisé la réalité augmentée sur mobile ?', 'Pokémon GO', 'Ingress', 'Minecraft Earth'],
    ['Quel éditeur publie la série Call of Duty ?', 'Activision', 'Electronic Arts', 'Ubisoft'],
    ['Quel studio polonais a créé The Witcher 3 ?', 'CD Projekt Red', 'BioWare', 'Bethesda'],
    ['Quel studio a créé Skyrim ?', 'Bethesda', 'Ubisoft', 'Capcom'],
    ['Quel jeu de FromSoftware sorti en 2022 a été imaginé avec George R. R. Martin ?', 'Elden Ring', 'Sekiro', 'Bloodborne'],
    ['Quel éditeur est derrière Assassin’s Creed ?', 'Ubisoft', 'Capcom', 'Konami'],
    ['Quel jeu de course de Nintendo propose des carapaces à lancer ?', 'Mario Kart', 'Gran Turismo', 'Need for Speed'],
    ['Quel jeu de course est développé par Polyphony Digital ?', 'Gran Turismo', 'Forza', 'F1'],
    ['Quel jeu de simulation de vie est développé par Maxis ?', 'Les Sims', 'Animal Crossing', 'Stardew Valley'],
    ['Quel moteur de jeu est développé par Epic Games ?', 'Unreal Engine', 'Unity', 'Godot'],
    ['Qui a créé la série Metal Gear ?', 'Hideo Kojima', 'Shigeru Miyamoto', 'Yu Suzuki'],
    ['Quelle série a pour mascotte un hérisson bleu ?', 'Sonic', 'Crash Bandicoot', 'Kirby'],
    ['Quel éditeur publie la série FIFA devenue EA Sports FC ?', 'Electronic Arts', 'Konami', 'Sega'],
    ['Quel jeu de football est édité par Konami ?', 'eFootball', 'EA Sports FC', 'Football Manager'],
    ['Quel est le but du jeu Pac-Man ?', 'Manger les pac-gommes en évitant les fantômes', 'Construire des maisons', 'Gagner une course de voitures'],
    ['Quel est le genre du jeu Stardew Valley ?', 'Simulation de ferme', 'Jeu de tir', 'Jeu de course'],
    ['Quel éditeur publie la série Pokémon avec Game Freak ?', 'Nintendo', 'Sony', 'Capcom'],
    ['Quelle console 2025 de Nintendo succède à la Switch ?', 'La Switch 2', 'La Wii U', 'Le GameCube'],
    ['Comment appelle-t-on le fait de jouer à des jeux vidéo en compétition organisée ?', 'L’e-sport', 'Le speedrun uniquement', 'Le cosplay']
  ],
  musique: [
    ['Quel artiste est surnommé le roi du mbalax ?', 'Youssou N’Dour', 'Baaba Maal', 'Ismaël Lô'],
    ['Quel chanteur sénégalais a chanté « Seven Seconds » avec Neneh Cherry ?', 'Youssou N’Dour', 'Ismaël Lô', 'Omar Pène'],
    ['Quel groupe sénégalais est dirigé par Omar Pène ?', 'Le Super Diamono', 'L’Étoile de Dakar', 'L’Orchestra Baobab'],
    ['Quel groupe sénégalais a enregistré l’album « Specialist in All Styles » ?', 'L’Orchestra Baobab', 'Le Super Étoile', 'Xalam'],
    ['Quel chanteur sénégalais est l’auteur de « Tajabone » ?', 'Ismaël Lô', 'Youssou N’Dour', 'Baaba Maal'],
    ['Quel instrument d’Afrique de l’Ouest possède 21 cordes ?', 'La kora', 'Le balafon', 'Le djembé'],
    ['Quel instrument africain ressemble à un xylophone ?', 'Le balafon', 'La kora', 'Le sabar'],
    ['Comment appelle-t-on le tambour d’aisselle ou tambour parlant ?', 'Le tama', 'La kora', 'Le djembé'],
    ['Quel groupe de rap sénégalais pionnier a été fondé par Didier Awadi et Duggy-Tee ?', 'Positive Black Soul', 'Daara J', 'Pee Froiss'],
    ['Qui a chanté « Pata Pata » ?', 'Miriam Makeba', 'Angélique Kidjo', 'Cesária Évora'],
    ['Quelle chanteuse du Cap-Vert était surnommée la diva aux pieds nus ?', 'Cesária Évora', 'Miriam Makeba', 'Angélique Kidjo'],
    ['Quel artiste nigérian est le pionnier de l’afrobeat ?', 'Fela Kuti', 'Burna Boy', 'Wizkid'],
    ['Quel artiste nigérian a remporté un Grammy en 2021 pour « Twice as Tall » ?', 'Burna Boy', 'Wizkid', 'Davido'],
    ['Quel chanteur jamaïcain a popularisé le reggae dans le monde ?', 'Bob Marley', 'Peter Tosh', 'Jimmy Cliff'],
    ['Quel artiste a sorti l’album « Thriller » ?', 'Michael Jackson', 'Prince', 'Stevie Wonder'],
    ['Quel groupe britannique a chanté « Hey Jude » ?', 'The Beatles', 'Queen', 'The Rolling Stones'],
    ['Qui était le chanteur du groupe Queen ?', 'Freddie Mercury', 'David Bowie', 'Elton John'],
    ['Combien de cordes a une guitare classique ?', '6', '4', '7'],
    ['Combien de touches compte un piano standard ?', '88', '76', '100'],
    ['Combien de notes compte la gamme de do majeur ?', '7', '5', '12'],
    ['Quel compositeur devenu sourd a écrit la 9e symphonie ?', 'Ludwig van Beethoven', 'Wolfgang Amadeus Mozart', 'Jean-Sébastien Bach'],
    ['Quel compositeur a écrit « La Flûte enchantée » ?', 'Mozart', 'Beethoven', 'Verdi'],
    ['Quel instrument fait partie de la famille des cuivres ?', 'La trompette', 'La flûte', 'La clarinette'],
    ['Quel genre musical est né à La Nouvelle-Orléans ?', 'Le jazz', 'La salsa', 'Le reggae'],
    ['Dans quel quartier de New York est né le hip-hop ?', 'Le Bronx', 'Harlem', 'Brooklyn'],
    ['Quelle chanteuse a interprété « Waka Waka » ?', 'Shakira', 'Beyoncé', 'Rihanna'],
    ['Quelle artiste est surnommée la reine de la pop ?', 'Madonna', 'Beyoncé', 'Rihanna'],
    ['Quelle artiste a sorti l’album « Lemonade » en 2016 ?', 'Beyoncé', 'Rihanna', 'Adele'],
    ['Quelle chanteuse a sorti l’album « 21 » ?', 'Adele', 'Taylor Swift', 'Lady Gaga'],
    ['Quel chanteur belge a sorti « Alors on danse » ?', 'Stromae', 'Angèle', 'Dadju'],
    ['Qui a peint « La Nuit étoilée » ?', 'Vincent van Gogh', 'Claude Monet', 'Pablo Picasso'],
    ['Qui a peint « Guernica » ?', 'Pablo Picasso', 'Salvador Dalí', 'Joan Miró'],
    ['Dans quel musée est exposée la Joconde ?', 'Le Louvre', 'Le Prado', 'Les Offices'],
    ['Quel artiste a peint le plafond de la chapelle Sixtine ?', 'Michel-Ange', 'Léonard de Vinci', 'Raphaël'],
    ['Quel architecte a conçu la Sagrada Família ?', 'Antoni Gaudí', 'Le Corbusier', 'Frank Gehry'],
    ['Quel peintre est associé au mouvement impressionniste ?', 'Claude Monet', 'Pablo Picasso', 'Salvador Dalí'],
    ['Quelle couleur obtient-on en mélangeant du bleu et du jaune ?', 'Le vert', 'L’orange', 'Le violet'],
    ['Combien de couleurs primaires compte-t-on en peinture traditionnelle ?', '3', '2', '4'],
    ['Comment s’appelle la biennale d’art contemporain de Dakar ?', 'Dak’Art', 'Le FESPACO', 'La Biennale de Venise'],
    ['Quel festival de cinéma panafricain a lieu à Ouagadougou ?', 'Le FESPACO', 'Dak’Art', 'Le festival de Cannes'],
    ['Quel musée dakarois inauguré en 2018 est consacré aux civilisations noires ?', 'Le Musée des Civilisations noires', 'Le Musée de la Femme', 'Le Musée de la Mer'],
    ['Quel sculpteur sénégalais est célèbre pour ses monumentales sculptures de lutteurs nouba ?', 'Ousmane Sow', 'Iba Ndiaye', 'Souleymane Keïta'],
    ['Quel cinéaste a réalisé « Touki Bouki » ?', 'Djibril Diop Mambéty', 'Ousmane Sembène', 'Moussa Sène Absa'],
    ['Qui a réalisé « La Noire de… » en 1966 ?', 'Ousmane Sembène', 'Abderrahmane Sissako', 'Mahamat-Saleh Haroun'],
    ['Quel instrument à clavier fonctionne avec des tuyaux et des pédales ?', 'L’orgue', 'L’accordéon', 'Le synthétiseur'],
    ['Quel style musical est associé à la Côte d’Ivoire et au coupé-décalé ?', 'Le coupé-décalé', 'Le mbalax', 'L’afrobeat'],
    ['De quel pays vient la rumba congolaise ?', 'Du Congo (RDC et Congo-Brazzaville)', 'Du Mali', 'Du Sénégal'],
    ['Quel instrument à cordes pincées est typique de la musique mandingue ?', 'La kora', 'Le violon', 'Le saxophone'],
    ['Quel instrument est joué par Louis Armstrong ?', 'La trompette', 'Le piano', 'La batterie'],
    ['Quel style de musique est célèbre pour ses rimes et ses beats ?', 'Le rap', 'La valse', 'Le blues'],
    ['Quel est le nom de l’instrument à vent en bois avec une anche simple ?', 'La clarinette', 'La trompette', 'Le trombone'],
    ['Comment appelle-t-on la personne qui dirige un orchestre ?', 'Un chef d’orchestre', 'Un metteur en scène', 'Un producteur'],
    ['Qu’est-ce qu’un « beat » en musique ?', 'Le rythme de base d’un morceau', 'Un instrument à cordes', 'Un type de micro']
  ],
  tech: [
    ['Qui a cofondé Microsoft avec Paul Allen ?', 'Bill Gates', 'Steve Jobs', 'Mark Zuckerberg'],
    ['Qui a cofondé Apple avec Steve Wozniak ?', 'Steve Jobs', 'Bill Gates', 'Elon Musk'],
    ['Qui a créé Facebook ?', 'Mark Zuckerberg', 'Jack Dorsey', 'Larry Page'],
    ['Quelle entreprise possède Instagram ?', 'Meta', 'Snap', 'ByteDance'],
    ['Qui a fondé Amazon ?', 'Jeff Bezos', 'Jack Ma', 'Larry Ellison'],
    ['Qui a fondé Alibaba ?', 'Jack Ma', 'Pony Ma', 'Robin Li'],
    ['Quel entrepreneur dirige SpaceX ?', 'Elon Musk', 'Jeff Bezos', 'Richard Branson'],
    ['Que signifie HTML ?', 'HyperText Markup Language', 'High Tech Modern Language', 'Home Tool Markup Level'],
    ['Que signifie URL ?', 'Uniform Resource Locator', 'Universal Reading Link', 'United Remote Layer'],
    ['Que signifie USB ?', 'Universal Serial Bus', 'United System Base', 'Ultra Speed Bridge'],
    ['Que signifie GPS ?', 'Global Positioning System', 'General Place Service', 'Global Phone Signal'],
    ['Que désigne la RAM d’un ordinateur ?', 'La mémoire vive', 'Le processeur', 'La carte mère'],
    ['Que désigne le CPU ?', 'Le processeur', 'La carte graphique', 'Le disque dur'],
    ['Que signifie SSD ?', 'Solid State Drive', 'Super Speed Disk', 'System Storage Device'],
    ['Combien de bits contient un octet ?', '8', '4', '16'],
    ['Que signifie VPN ?', 'Réseau privé virtuel', 'Protocole de navigation vérifié', 'Pare-feu public numérique'],
    ['Que désigne une PWA ?', 'Une application web installable', 'Un virus informatique', 'Un langage de programmation'],
    ['Quel langage structure le contenu des pages web ?', 'HTML', 'Python', 'SQL'],
    ['Quel langage met en forme les pages web ?', 'CSS', 'HTML', 'PHP'],
    ['Quel langage de programmation s’exécute dans les navigateurs ?', 'JavaScript', 'C++', 'Rust'],
    ['Quel langage a pour logo deux serpents bleu et jaune ?', 'Python', 'Java', 'Ruby'],
    ['Que signifie API ?', 'Interface de programmation applicative', 'Application pour internet', 'Accès public à l’information'],
    ['Quel système mobile est développé par Google ?', 'Android', 'iOS', 'Windows Phone'],
    ['Quel est le moteur de recherche le plus utilisé au monde ?', 'Google', 'Bing', 'Yahoo'],
    ['Quel service de paiement mobile est très utilisé au Sénégal ?', 'Wave', 'PayPal', 'Venmo'],
    ['Quel service d’argent mobile appartient à Orange au Sénégal ?', 'Orange Money', 'M-Pesa', 'MTN MoMo'],
    ['Quel opérateur de télécommunications est historique au Sénégal ?', 'Sonatel', 'Free', 'Expresso'],
    ['Dans quel pays est né le service M-Pesa ?', 'Au Kenya', 'Au Nigeria', 'Au Ghana'],
    ['Quelle application de messagerie est la plus utilisée au Sénégal ?', 'WhatsApp', 'Telegram', 'Signal'],
    ['En quelle année le premier iPhone est-il sorti ?', '2007', '2005', '2010'],
    ['Qui a inventé le World Wide Web ?', 'Tim Berners-Lee', 'Vint Cerf', 'Linus Torvalds'],
    ['Qui a créé le noyau Linux ?', 'Linus Torvalds', 'Bill Gates', 'Dennis Ritchie'],
    ['Qu’est-ce que Linux ?', 'Un système d’exploitation libre', 'Un navigateur web', 'Un langage de programmation'],
    ['Quel site d’hébergement de code appartient à Microsoft ?', 'GitHub', 'GitLab', 'Bitbucket'],
    ['Qui est considérée comme la première programmeuse de l’histoire ?', 'Ada Lovelace', 'Grace Hopper', 'Margaret Hamilton'],
    ['Que désigne le cloud computing ?', 'Des services informatiques accessibles via Internet', 'La météo en ligne', 'Un type de câble'],
    ['Que signifie SaaS ?', 'Logiciel en tant que service', 'Serveur à accès sécurisé', 'Système d’archivage associé'],
    ['Que signifie UX ?', 'Expérience utilisateur', 'Unité d’extension', 'Utilitaire express'],
    ['Que désigne le phishing ?', 'Une arnaque par hameçonnage', 'Un logiciel de pêche', 'Une mise à jour'],
    ['Que signifie MVP pour une startup ?', 'Produit minimum viable', 'Meilleur joueur de la valeur', 'Marché à valeur privée'],
    ['Que désigne une licorne dans le monde des startups ?', 'Une startup valorisée à plus d’un milliard de dollars', 'Une startup en faillite', 'Une startup de moins d’un an'],
    ['Que désigne une levée de fonds ?', 'Chercher des investisseurs pour financer l’entreprise', 'Fermer une entreprise', 'Payer ses impôts'],
    ['Quel est le nom d’un célèbre accélérateur de startups de la Silicon Valley ?', 'Y Combinator', 'Station F', 'Flat6Labs'],
    ['Dans quel État américain se trouve la Silicon Valley ?', 'La Californie', 'Le Texas', 'New York'],
    ['Quelle entreprise a créé ChatGPT ?', 'OpenAI', 'Anthropic', 'Google'],
    ['Que signifie LLM dans l’intelligence artificielle ?', 'Grand modèle de langage', 'Logique de lecture mobile', 'Lien local multimédia'],
    ['Quelle technologie sous-tend le Bitcoin ?', 'La blockchain', 'Le cloud', 'Le Wi-Fi'],
    ['Qui est le créateur présumé du Bitcoin sous pseudonyme ?', 'Satoshi Nakamoto', 'Vitalik Buterin', 'Elon Musk'],
    ['Que signifie 5G ?', 'La cinquième génération de réseau mobile', 'Cinq gigaoctets de données', 'Cinq gigahertz de fréquence'],
    ['Qu’est-ce qu’un bug informatique ?', 'Une erreur dans un programme', 'Un virus volontaire', 'Une mise à jour'],
    ['Que signifie open source ?', 'Code source accessible et modifiable', 'Logiciel payant', 'Logiciel sans Internet'],
    ['Quel outil sert à créer des applications mobiles multiplateformes avec JavaScript ?', 'React Native', 'Photoshop', 'Excel'],
    ['Que désigne le sigle FAI ?', 'Fournisseur d’accès à Internet', 'Fichier d’archive interne', 'Forum d’aide informatique'],
    ['Que désigne un mot de passe robuste ?', 'Long, varié et unique', 'Le prénom de l’utilisateur', 'La date de naissance'],
    ['Que permet l’authentification à deux facteurs ?', 'Renforcer la sécurité d’un compte', 'Accélérer la connexion', 'Supprimer son compte'],
    ['Quel est le rôle d’un pare-feu informatique ?', 'Filtrer le trafic réseau pour protéger un système', 'Refroidir l’ordinateur', 'Augmenter la mémoire'],
    ['Que signifie IA ?', 'Intelligence artificielle', 'Interface avancée', 'Instruction automatique']
  ]
};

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
// Le compteur est envoyé au plus toutes les 10 secondes, pas à chaque connexion.
let compteurAChanger = false;
function diffuserCompteur() {
  compteurAChanger = true;
}
setInterval(() => {
  if (!compteurAChanger) return;
  compteurAChanger = false;
  io.emit('online_count', enLigne());
}, 10000);

/** Envoi confirmé : le message reste en attente tant que le destinataire ne l'a pas reçu. */
function livrer(dest, message) {
  dest.attente.set(message.id, message);
  if (dest.attente.size > 50) dest.attente.delete(dest.attente.keys().next().value);
  if (!dest.absent) dest.socket.emit('message', message, () => dest.attente.delete(message.id));
}

/** Normalise un thème reçu : sans accents, sans espaces autour, en minuscules ; accepte aussi les libellés. */
const sansAccentsTheme = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const LIBELLES_THEMES = {
  libre: 'Discussion libre', anime: 'Anime & Manga', debats: 'Débats & Société', culture: 'Culture générale',
  religion: 'Religion & Spiritualité', travail: 'Travail & Carrière', etudes: 'Études & Formation',
  sport: 'Sport', gaming: 'Gaming', musique: 'Musique & Arts', tech: 'Tech & Entrepreneuriat'
};
const ALIAS_THEMES = {};
for (const cle of Object.keys(LIBELLES_THEMES)) {
  ALIAS_THEMES[sansAccentsTheme(cle)] = cle;
  ALIAS_THEMES[sansAccentsTheme(LIBELLES_THEMES[cle])] = cle;
}
function normaliserTheme(valeur) {
  return ALIAS_THEMES[sansAccentsTheme(valeur)] || 'libre';
}

/** Deux salons sont compatibles si l'un des deux est "all", ou s'ils sont identiques. */
function salonsCompatibles() {
  return true; // plus de zones : la mise en relation se fait uniquement par thème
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
  user.salle = null;
  user.suite = '';
  if (!user.partner) return;
  const autre = users.get(user.partner);
  user.partner = null;
  if (autre) {
    autre.partner = null;
    autre.messages.clear();
    autre.attente.clear();
    autre.quiz = null;
    autre.score = 0;
    autre.salle = null;
    if (prevenir) autre.socket.emit('partner_left');
  }
}

function associer(a, b) {
  a.dernier = b.id;
  b.dernier = a.id;
  a.partner = b.id;
  b.partner = a.id;
  const salonCommun = salonEffectif(a.salon, b.salon);
  const theme = a.theme === 'libre' ? b.theme : a.theme;
  const sujet = THEMES[theme][Math.floor(Math.random() * THEMES[theme].length)];
  const salle = { theme, usedQuestionIndices: new Set() }; // questions déjà posées dans cette discussion
  a.salle = salle;
  b.salle = salle;
  a.socket.emit('matched', { room: salonCommun, theme, icebreaker: sujet, partnerCountry: b.pays });
  b.socket.emit('matched', { room: salonCommun, theme, icebreaker: sujet, partnerCountry: a.pays });
}

/** Thème strict : on ne s'associe qu'avec exactement le même choix. */
function peuventMatcher(a, b) {
  const maintenant = Date.now();
  // On évite de remettre tout de suite les deux mêmes personnes ensemble, sauf si elles attendent depuis plus de 5 s.
  const attenteLongue = maintenant - (a.fileDepuis || 0) > 5000 && maintenant - (b.fileDepuis || 0) > 5000;
  return !a.absent && !b.absent && a.theme === b.theme
    && (attenteLongue || (a.dernier !== b.id && b.dernier !== a.id))
    && salonsCompatibles(a.salon, b.salon)
    && !pairBloquee(paire(a.empreinte, b.empreinte));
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
  diffuserCompteur();
}

/* ------------------------------------------------------------
 * 5. Gestion des connexions
 * ---------------------------------------------------------- */
/** Rattache une socket à la session identifiée par son jeton : reprise de la salle ou nouvelle session. */
function rattacher(socket, token, pays, empreinte) {
  let user = users.get(token);
  if (user) {
    const ancien = user.socket;
    clearTimeout(user.minuteur);
    user.minuteur = null;
    user.socket = socket;
    user.absent = false;
    user.absentDepuis = 0;
    if (ancien && ancien.id !== socket.id) ancien.disconnect(true);
  } else {
    user = {
      id: token, socket, pays, empreinte,
      salon: 'all', theme: 'libre', partner: null, dernier: null, absent: false, absentDepuis: 0, minuteur: null,
      messages: new Map(), attente: new Map(), suite: '',
      blocages: 0, horodatages: [], dernierFind: 0, fileDepuis: 0, salle: null, quiz: null, score: 0
    };
    users.set(token, user);
  }
  return user;
}

/** Envoie au client l'état de sa session : salle en cours, messages en attente, quiz, compteur. */
function synchroniser(user) {
  const socket = user.socket;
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
  socket.emit('online_count', enLigne());
}

/** Connexion perdue : la salle reste ouverte GRACE_MS, l'interlocuteur voit « Reconnexion... ». */
function marquerAbsent(user) {
  if (user.absent) return;
  user.absent = true;
  user.absentDepuis = Date.now();
  retirerDeLaFile(user.id);
  const autre = user.partner && users.get(user.partner);
  if (autre && !autre.absent) autre.socket.emit('partner_away');
  clearTimeout(user.minuteur);
  user.minuteur = setTimeout(() => supprimer(user), GRACE_MS);
  diffuserCompteur();
}

io.on('connection', (socket) => {
  const pays = detecterPays(socket);
  const empreinte = crypto.createHash('sha256').update(SEL + ipDuClient(socket)).digest('hex');
  if (estBanni(empreinte)) {
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }
  const recu = socket.handshake.auth && socket.handshake.auth.token;
  const token = typeof recu === 'string' && TOKEN_RE.test(recu) ? recu : crypto.randomUUID();
  let user = rattacher(socket, token, pays, empreinte);
  synchroniser(user);
  diffuserCompteur();

  /* --- Reprise explicite de session : envoyée par le client dès qu'il se reconnecte en discussion --- */
  socket.on('resume_session', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const jeton = donnees && typeof donnees.sessionToken === 'string' ? donnees.sessionToken : '';
    if (!TOKEN_RE.test(jeton)) return ack({ ok: false });
    if (jeton !== user.id) {
      // Le jeton désigne une autre session (la nôtre est une session vide créée à la connexion) : on la reprend.
      const existant = users.get(jeton);
      if (!existant || user.partner) return ack({ ok: false });
      clearTimeout(user.minuteur);
      retirerDeLaFile(user.id);
      users.delete(user.id);
      user = rattacher(socket, jeton, pays, empreinte);
    }
    synchroniser(user);
    diffuserCompteur();
    ack({ ok: true, salle: Boolean(user.partner && users.get(user.partner)) });
  });

  /* --- Quiz à deux --- */
  socket.on('quiz_start', () => {
    const autre = user.partner && users.get(user.partner);
    if (!autre || user.quiz || !user.salle) return;
    const salle = user.salle;
    const banque = QUIZ_PAR_THEME[salle.theme] || QUIZ_PAR_THEME.libre;
    const disponibles = [];
    for (let i = 0; i < banque.length; i++) if (!salle.usedQuestionIndices.has(i)) disponibles.push(i);
    if (!disponibles.length) {
      user.socket.emit('quiz_epuise');
      autre.socket.emit('quiz_epuise');
      return;
    }
    const choisie = disponibles[Math.floor(Math.random() * disponibles.length)];
    salle.usedQuestionIndices.add(choisie);
    const [question, bonne, ...fausses] = banque[choisie];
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

    const salon = 'all'; // zone supprimée : tout le monde est dans le même salon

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
    user.theme = normaliserTheme(donnees && donnees.theme);
    user.fileDepuis = maintenant;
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

    if (MODERATION_MOTS && contenuInterdit(propre)) return ack({ ok: false, bloque: true, motif: 'interdit' });
    if (MODERATION_CONTACTS && contientContact(propre, user)) return ack({ ok: false, bloque: true, motif: 'contact' });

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
    blockedPairs.set(paire(user.empreinte, cible), Date.now() + BLOCAGE_MS);
    let fiche = signaleurs.get(cible);
    if (!fiche) { fiche = { par: new Set(), depuis: Date.now() }; signaleurs.set(cible, fiche); }
    fiche.par.add(user.empreinte);
    quitterPartenaire(user, true);
    socket.emit('report_ack');
  });

  /* --- Déconnexion : 60 secondes pour revenir --- */
  socket.on('disconnect', () => {
    if (user.socket !== socket || users.get(user.id) !== user) return;
    marquerAbsent(user);
  });
});

/* ------------------------------------------------------------
 * 6. Tâche périodique : retente le matchmaking par sécurité.
 * ---------------------------------------------------------- */
setInterval(traiterFile, 2000);

/* ------------------------------------------------------------
 * 6 bis. Nettoyage mémoire toutes les 60 secondes (anti-fuite à 1 000+ connectés)
 * Purge : cadence d'envoi (horodatages), dernier partenaire, références orphelines,
 * signalements et blocages expirés, bannissements expirés, sessions expirées.
 * ---------------------------------------------------------- */
let passesNettoyage = 0;
function nettoyerMemoire() {
  try {
    const maintenant = Date.now();

    // 1. Sessions expirées ou fantômes (socket coupée sans événement de déconnexion)
    for (const u of Array.from(users.values())) {
      if (!u.absent && u.socket && !u.socket.connected) marquerAbsent(u);
      else if (u.absent && maintenant - u.absentDepuis > GRACE_MS + 15000) supprimer(u);
    }

    // 2. Données par utilisateur : cadence d'envoi, dernier partenaire, références orphelines
    for (const u of users.values()) {
      u.horodatages = u.horodatages.filter((t) => maintenant - t < FLOOD_FENETRE_MS);
      if (u.dernier && !users.has(u.dernier)) u.dernier = null;
      if (u.partner && !users.has(u.partner)) {
        u.partner = null;
        u.quiz = null;
        u.salle = null;
        u.score = 0;
        u.messages.clear();
        u.attente.clear();
      }
      if (!u.partner) {
        u.blocages = 0;
        if (u.messages.size) u.messages.clear();
      }
    }

    // 3. Blocages de paires, signalements et bannissements expirés
    for (const [cle, fin] of blockedPairs) if (fin <= maintenant) blockedPairs.delete(cle);
    for (const [cle, fiche] of signaleurs) if (maintenant - fiche.depuis > BLOCAGE_MS) signaleurs.delete(cle);
    for (const [cle, fin] of bannis) if (fin <= maintenant) bannis.delete(cle);

    // 4. File d'attente et journal des origines refusées
    file = file.filter((id) => users.has(id));
    if (originesRefuseesVues.size > 200) originesRefuseesVues.clear();

    // 5. Suivi mémoire dans les journaux Render (toutes les 5 minutes, ou dès que le tas dépasse 350 Mo)
    passesNettoyage += 1;
    const heapMo = Math.round(process.memoryUsage().heapUsed / 1048576);
    if (heapMo > 350 || passesNettoyage % 5 === 0) {
      console.log(`[waxtaan] mémoire : tas ${heapMo} Mo, sessions ${users.size}, file ${file.length}, paires bloquées ${blockedPairs.size}`);
    }
  } catch (err) {
    console.error('[waxtaan] Nettoyage mémoire :', err);
  }
}
setInterval(nettoyerMemoire, 60 * 1000);

/* ------------------------------------------------------------
 * 7. Démarrage
 * ---------------------------------------------------------- */
server.listen(PORT, () => {
  console.log(`Waxtaan est lancé sur http://localhost:${PORT}`);
  console.log(`Filtre géographique : ${ENABLE_GEO_FILTER ? 'ACTIVÉ' : 'désactivé'}`);
  console.log(`Origines autorisées : ${ORIGINES_AUTORISEES.length ? ORIGINES_AUTORISEES.join(', ') : '(aucune, localhost uniquement)'}`);
});
