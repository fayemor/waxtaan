'use strict';
/* Contrôle des banques de quiz : node scripts/validate-quiz.js [domaine ...]
 * Sans argument : tous les fichiers de data/quiz. Code de sortie 1 au moindre problème bloquant.
 * Vérifie aussi que la liste des domaines correspond aux thèmes du serveur et du site. */
const fs = require('fs');
const path = require('path');
const banque = require('../quiz');

const ATTENDU = { total: 100, easy: 15, medium: 65, hard: 20 };
// Banques plus courtes, ajoutées le 29/12/2026 : seulement un minimum de questions.
const COURTES = { expert: 40, films: 20, livres: 20, kdrama: 20 };
const ANCRES = ['sn', 'fr', 'intl'];
const sansAccents = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const norm = (t) => sansAccents(t).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const mots = (t) => new Set(norm(t).split(' ').filter((m) => m.length >= 4));
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const m of a) if (b.has(m)) inter++;
  return inter / (a.size + b.size - inter);
}
const phrases = (t) => (t.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || []).filter((x) => x.trim().length > 2).length;

let erreurs = 0;
const bloque = (m) => { erreurs++; console.log('  ERREUR  ' + m); };
const avertit = (m) => console.log('  attention  ' + m);

/* --- 1. Cohérence des domaines : quiz.js, serveur, site --- */
console.log('Domaines');
const serveur = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const bloc = serveur.match(/const LIBELLES_THEMES = \{([\s\S]*?)\n\};/);
const clesServeur = bloc ? [...bloc[1].matchAll(/(\w+):\s*'/g)].map((m) => m[1]) : [];
const cheminSite = path.join(__dirname, '..', '..', 'frontend', 'public', 'index.html');
let clesSite = null;
if (fs.existsSync(cheminSite)) {
  const html = fs.readFileSync(cheminSite, 'utf8');
  const tab = html.match(/const THEMES = \[([\s\S]*?)\n\s*\];/);
  // Les salons sans quiz (Écoute & Bienveillance) sont dans le menu du site mais n'ont pas de domaine de quiz.
  const SALONS_SANS_QUIZ = ['ecoute'];
  clesSite = tab ? [...tab[1].matchAll(/\[\s*'(\w+)'\s*,/g)].map((m) => m[1]).filter((c) => !SALONS_SANS_QUIZ.includes(c)) : [];
}
const memes = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
if (!memes(clesServeur, banque.DOMAINES)) bloque('quiz.js et les thèmes du serveur diffèrent : ' + JSON.stringify({ quiz: banque.DOMAINES, serveur: clesServeur }));
if (clesSite && !memes(clesSite, banque.DOMAINES)) bloque('quiz.js et le menu du site diffèrent : ' + JSON.stringify({ quiz: banque.DOMAINES, site: clesSite }));
if (!erreurs) console.log('  ok : ' + banque.DOMAINES.length + ' domaines identiques (quiz.js, serveur' + (clesSite ? ', menu du site' : '') + ')');

/* --- 2. Fichiers --- */
const demandes = process.argv.slice(2);
const fichiers = fs.readdirSync(banque.DOSSIER).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
const cibles = demandes.length ? demandes : fichiers;
for (const f of fichiers) if (!banque.DOMAINES.includes(f) && !banque.COMMUNS.includes(f)) bloque('fichier sans domaine connu : ' + f + '.json');

const toutesQuestions = []; // pour la détection de doublons entre domaines
for (const dom of cibles) {
  console.log('\n' + dom);
  const chemin = path.join(banque.DOSSIER, dom + '.json');
  if (!fs.existsSync(chemin)) { bloque('fichier absent'); continue; }
  let data;
  try { data = JSON.parse(fs.readFileSync(chemin, 'utf8')); } catch (e) { bloque('JSON invalide : ' + e.message); continue; }
  if (data.domain !== dom) bloque('champ "domain" = ' + data.domain);
  const qs = Array.isArray(data.questions) ? data.questions : [];
  const cpt = { easy: 0, medium: 0, hard: 0 };
  const ids = new Set();
  const ancres = { sn: 0, fr: 0, intl: 0 };
  let plusLongue = 0;
  qs.forEach((x, n) => {
    const etiq = (x && x.id) || '#' + (n + 1);
    const pb = (m) => bloque(etiq + ' : ' + m);
    if (!x || typeof x !== 'object') return pb('entrée invalide');
    if (!new RegExp('^' + dom + '-\\d{3}$').test(x.id || '')) pb('identifiant invalide');
    if (ids.has(x.id)) pb('identifiant en double'); ids.add(x.id);
    if (!banque.NIVEAUX.includes(x.difficulty)) pb('difficulté invalide'); else cpt[x.difficulty]++;
    if (!ANCRES.includes(x.anchor)) pb('ancrage invalide'); else ancres[x.anchor]++;
    if (typeof x.q !== 'string' || x.q.trim().length < 10) return pb('question vide ou trop courte');
    if (!/\?$/.test(x.q.trim())) avertit(etiq + ' : la question ne se termine pas par « ? »');
    if (typeof x.correct !== 'string' || !x.correct.trim()) return pb('bonne réponse vide');
    if (!Array.isArray(x.wrong) || x.wrong.length !== 3 || x.wrong.some((w) => typeof w !== 'string' || !w.trim())) return pb('il faut exactement 3 mauvaises réponses non vides');
    const choix = [x.correct, ...x.wrong];
    if (new Set(choix.map(norm)).size !== 4) pb('choix identiques (même après retrait des accents et de la casse)');
    if (typeof x.explain !== 'string' || x.explain.trim().length < 15) pb('explication absente');
    else {
      if (phrases(x.explain) > 2) pb('explication de plus de 2 phrases');
      if (x.explain.length > 220) pb('explication trop longue (' + x.explain.length + ' caractères)');
    }
    if (x.src && !/^https?:\/\//.test(x.src)) pb('src doit être une adresse web');
    if (choix.some((c) => c.length > 90)) pb('un choix dépasse 90 caractères');
    const longueurs = choix.map((c) => c.length);
    if (x.correct.length === Math.max(...longueurs) && longueurs.filter((l) => l === x.correct.length).length === 1) plusLongue++;
  });
  if (COURTES[dom]) { if (qs.length < COURTES[dom]) bloque('il faut au moins ' + COURTES[dom] + ' questions'); }
  else if (qs.length !== ATTENDU.total) bloque('il faut ' + ATTENDU.total + ' questions, il y en a ' + qs.length);
  if (!COURTES[dom]) for (const n of ['easy', 'medium', 'hard']) if (cpt[n] !== ATTENDU[n]) bloque('difficulté ' + n + ' : ' + cpt[n] + ' au lieu de ' + ATTENDU[n]);
  if (plusLongue > qs.length * 0.4) bloque('la bonne réponse est la plus longue dans ' + plusLongue + ' questions sur ' + qs.length + ' (indice trop visible)');

  /* doublons dans le domaine */
  const vus = new Map();
  const motsQ = qs.map((x) => mots(x.q || ''));
  const motsC = qs.map((x) => mots(x.correct || ''));
  for (let i = 0; i < qs.length; i++) {
    const cle = norm(qs[i].q || '');
    if (vus.has(cle)) bloque(qs[i].id + ' et ' + qs[vus.get(cle)].id + ' : questions identiques');
    vus.set(cle, i);
    for (let j = i + 1; j < qs.length; j++) {
      const sq = jaccard(motsQ[i], motsQ[j]);
      if (sq >= 0.7) bloque(qs[i].id + ' et ' + qs[j].id + ' : questions quasi identiques (' + sq.toFixed(2) + ')');
      else if (norm(qs[i].correct) === norm(qs[j].correct) && sq >= 0.35) bloque(qs[i].id + ' et ' + qs[j].id + ' : même réponse sur des questions proches (' + sq.toFixed(2) + ')');
      else if (sq >= 0.55 && jaccard(motsC[i], motsC[j]) >= 0.5) avertit(qs[i].id + ' et ' + qs[j].id + ' : questions proches, à relire');
    }
    toutesQuestions.push({ dom, id: qs[i].id, cle });
  }
  const poids = fs.statSync(chemin).size;
  const ent = (n) => Math.round((n / (qs.length || 1)) * 100);
  console.log('  ' + qs.length + ' questions : facile ' + cpt.easy + ', moyen ' + cpt.medium + ', difficile ' + cpt.hard +
    ' | ancrage sn ' + ent(ancres.sn) + ' %, fr ' + ent(ancres.fr) + ' %, intl ' + ent(ancres.intl) + ' %' +
    ' | bonne réponse la plus longue : ' + plusLongue + ' | ' + (poids / 1024).toFixed(1) + ' Ko');
}

/* --- 3. Doublons entre domaines --- */
const parCle = new Map();
for (const t of toutesQuestions) {
  if (parCle.has(t.cle) && parCle.get(t.cle).dom !== t.dom) bloque(t.id + ' et ' + parCle.get(t.cle).id + ' : même question dans deux domaines');
  parCle.set(t.cle, t);
}
console.log('\n' + (erreurs ? 'ECHEC : ' + erreurs + ' problème(s)' : 'TOUT OK'));
process.exit(erreurs ? 1 : 0);
