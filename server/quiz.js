'use strict';
/* Banque de quiz : un fichier JSON par domaine, data/quiz/<domaine>.json.
 *
 * - Rien n'est lu au démarrage du serveur ni à l'arrivée d'un visiteur.
 * - Au premier quiz d'un domaine, le fichier est lu une seule fois (même si deux joueurs cliquent en même temps),
 *   puis gardé en mémoire (champs utiles seulement). Aucun fichier n'est jamais envoyé au navigateur.
 * - Le serveur n'envoie qu'une question à la fois, sans la bonne réponse. La réponse et l'explication
 *   ne partent qu'une fois que les deux joueurs ont répondu.
 * - DOMAINES est l'unique liste des domaines : elle doit rester identique aux clés des thèmes du site
 *   (scripts/validate-quiz.js le vérifie, côté serveur et côté client).
 */
const fs = require('fs');
const path = require('path');

const DOSSIER = path.join(__dirname, 'data', 'quiz');
const DOMAINES = [
  'libre', 'conseils', 'anime', 'debats', 'culture', 'religion', 'travail', 'etudes', 'sport',
  'gaming', 'musique', 'tech', 'sante', 'business', 'elevage', 'agriculture', 'etranger',
  'films', 'livres', 'kdrama'
];
const COMMUNS = ['expert'];  // questions expertes, partagées par tous les thèmes de la Causerie : pas un salon
const NIVEAUX = ['easy', 'medium', 'hard', 'expert'];

const cache = new Map();     // domaine -> { domaine, questions: [{ id, diff, q, correct, wrong, explain }] } | null (pas de fichier)
const enCours = new Map();   // domaine -> promesse de lecture en cours

/** Garde seulement ce dont le serveur a besoin ; renvoie null si le fichier est inutilisable. */
function preparer(brut, domaine) {
  if (!brut || brut.domain !== domaine || !Array.isArray(brut.questions)) return null;
  const questions = [];
  for (const x of brut.questions) {
    if (!x || typeof x.q !== 'string' || typeof x.correct !== 'string' || !Array.isArray(x.wrong)) continue;
    if (x.wrong.length < 2 || x.wrong.some((w) => typeof w !== 'string') || !NIVEAUX.includes(x.difficulty)) continue;
    questions.push({
      id: String(x.id || ''), diff: x.difficulty, q: x.q, correct: x.correct,
      wrong: x.wrong.slice(0, 3), explain: typeof x.explain === 'string' ? x.explain : ''
    });
  }
  return questions.length ? { domaine, questions } : null;
}

/** Charge un domaine à la demande. Renvoie la banque, ou null s'il n'y a pas (encore) de fichier. */
function charger(domaine) {
  if (!DOMAINES.includes(domaine) && !COMMUNS.includes(domaine)) return Promise.resolve(null);
  if (cache.has(domaine)) return Promise.resolve(cache.get(domaine));
  if (enCours.has(domaine)) return enCours.get(domaine);
  const p = fs.promises.readFile(path.join(DOSSIER, domaine + '.json'), 'utf8')
    .then((texte) => {
      const banque = preparer(JSON.parse(texte), domaine);
      if (!banque) console.warn('[quiz] fichier inutilisable : ' + domaine + '.json');
      cache.set(domaine, banque);
      return banque;
    })
    .catch((e) => {
      if (e && e.code === 'ENOENT') cache.set(domaine, null); // domaine sans fichier : banque historique
      else console.warn('[quiz] lecture impossible : ' + domaine + ' (' + (e && e.message) + ')');
      return null;
    })
    .finally(() => { enCours.delete(domaine); });
  enCours.set(domaine, p);
  return p;
}

function metaSalle(salle) {
  if (!salle.quizMeta) salle.quizMeta = { erreurs: Object.create(null), derniere: null, nb: 0 };
  return salle.quizMeta;
}

/**
 * Choisit l'indice de la prochaine question, sans répétition dans la discussion (salle.usedQuestionIndices).
 * Règles : tirage uniforme parmi les questions restantes (la répartition du fichier est donc respectée) ;
 * la première question n'est jamais difficile ; jamais deux difficiles de suite ;
 * si l'un des deux joueurs a fait 2 erreurs de suite, la question suivante est facile, puis le tirage reprend.
 * Renvoie -1 quand toutes les questions ont été posées.
 */
function tirer(banque, salle) {
  const meta = metaSalle(salle);
  const qs = banque.questions;
  const libres = [];
  for (let i = 0; i < qs.length; i++) if (!salle.usedQuestionIndices.has(i)) libres.push(i);
  if (!libres.length) return -1;

  let pool = null;
  const serieNoire = Object.values(meta.erreurs).some((n) => n >= 2);
  if (serieNoire) {
    const faciles = libres.filter((i) => qs[i].diff === 'easy');
    if (faciles.length) { pool = faciles; meta.erreurs = Object.create(null); }
    else {
      const sansDur = libres.filter((i) => qs[i].diff !== 'hard');
      if (sansDur.length) pool = sansDur;
    }
  }
  if (!pool) {
    pool = libres;
    if (meta.derniere === 'hard' || meta.nb === 0) {
      const sansDur = pool.filter((i) => qs[i].diff !== 'hard');
      if (sansDur.length) pool = sansDur;
    }
  }
  const choisie = pool[Math.floor(Math.random() * pool.length)];
  meta.derniere = qs[choisie].diff;
  meta.nb += 1;
  return choisie;
}

/** À appeler quand les deux joueurs ont répondu : met à jour les séries d'erreurs. */
function noterReponse(salle, idJoueur, juste) {
  const meta = metaSalle(salle);
  meta.erreurs[idJoueur] = juste ? 0 : (meta.erreurs[idJoueur] || 0) + 1;
}

module.exports = { DOMAINES, COMMUNS, NIVEAUX, DOSSIER, charger, tirer, noterReponse, _cache: cache };
