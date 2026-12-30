'use strict';
/* « Mes dernières discussions » : pouvoir redemander quelqu'un pendant 48 h, si les deux sont d'accord.
 *
 * - Un lien = un code au hasard (128 bits), les empreintes des deux appareils, le salon, une date de fin et les deux pseudos
 *   tirés au hasard pour cette discussion. Jamais de message.
 * - Créé quand chacun a envoyé 5 messages en tête-à-tête (donc jamais sous 10 messages), jamais dans Confessions.
 * - Une demande par personne, par lien et par jour ; elle attend 24 h. Un refus, un signalement, un blocage ou une suspension efface le lien.
 * - Rien ne dit à l'un si l'autre est connecté.
 * - Gardé dans Upstash (table « waxtaan:liens »), par paquets toutes les 60 s ; sinon dans un fichier local.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DUREE_MS = 48 * 3600 * 1000;
const JOUR_MS = 24 * 3600 * 1000;
const MAX = 20000;            // liens gardés au total : au-delà, les plus anciens partent
const LOT_MS = 60 * 1000;
const TABLE = 'waxtaan:liens';
const FICHIER = process.env.LIENS_FILE || path.join(__dirname, 'data', 'liens.json');
const CODE_RE = /^[0-9a-f]{32}$/;

/** ctx : { upstash, upstashActif } */
module.exports = function creerLiens(ctx) {
  const liens = new Map();     // code -> { a, b, noms: [pseudo de a, pseudo de b], theme, fin, demande: { de, t } | null, vus: { [cle]: t } }
  const parCle = new Map();    // empreinte d'appareil -> codes
  const change = new Set();    // codes à enregistrer ou à effacer
  let lu = !ctx.upstashActif;

  function indexer(code, x) {
    liens.set(code, x);
    for (const cle of [x.a, x.b]) { if (!parCle.has(cle)) parCle.set(cle, new Set()); parCle.get(cle).add(code); }
  }
  function effacer(code) {
    const x = liens.get(code);
    if (!x) return false;
    liens.delete(code);
    for (const cle of [x.a, x.b]) { const s = parCle.get(cle); if (s) { s.delete(code); if (!s.size) parCle.delete(cle); } }
    change.add(code);
    return true;
  }
  const deLaCle = (cle) => [...(parCle.get(cle) || [])];
  const entre = (a, b) => deLaCle(a).find((code) => { const x = liens.get(code); return x.a === b || x.b === b; });
  const autre = (x, moi) => (x.a === moi ? x.b : x.a);

  /** Le lien, seulement si cette personne en fait partie et qu'il est encore valable. */
  function lire(code, moi) {
    const x = typeof code === 'string' && CODE_RE.test(code) ? liens.get(code) : null;
    return x && x.fin > Date.now() && (x.a === moi || x.b === moi) ? x : null;
  }
  /** Nouveau lien, ou le même s'ils en ont déjà un : il repart pour 48 h. */
  function creer(a, b, theme, nomA, nomB) {
    if (a === b) return null;
    let code = entre(a, b);
    if (code) { const x = liens.get(code); Object.assign(x, { theme, fin: Date.now() + DUREE_MS, demande: null, noms: x.a === a ? [nomA, nomB] : [nomB, nomA] }); }
    else {
      code = crypto.randomBytes(16).toString('hex');
      indexer(code, { a, b, noms: [nomA, nomB], theme, fin: Date.now() + DUREE_MS, demande: null, vus: {} });
      if (liens.size > MAX) effacer(liens.keys().next().value);
    }
    change.add(code);
    return code;
  }
  /** Pseudos vus par cette personne : le sien et celui de l'autre. */
  const pseudos = (x, moi) => (x.a === moi ? { moi: x.noms[0], lui: x.noms[1] } : { moi: x.noms[1], lui: x.noms[0] });
  const vue = (code, moi) => { const x = liens.get(code); const p = pseudos(x, moi); return { code, theme: x.theme, fin: x.fin, nom: p.lui, moi: p.moi }; };
  const demandeActive = (x) => Boolean(x.demande && Date.now() - x.demande.t < JOUR_MS);
  function demander(code, moi) {
    const x = lire(code, moi);
    if (!x) return { etat: 'indispo' };
    if (demandeActive(x) && x.demande.de !== moi) return { etat: 'reciproque', x };
    if (Date.now() - (x.vus[moi] || 0) < JOUR_MS) return { etat: 'deja' };
    x.vus[moi] = Date.now();
    x.demande = { de: moi, t: Date.now() };
    change.add(code);
    return { etat: 'envoyee', x };
  }
  /** L'autre a dit oui mais ne peut pas être joint tout de suite : c'est à lui de confirmer à son retour (la demande garde son heure). */
  function retourner(code, x, moi) { x.demande = { de: moi, t: x.demande.t, oui: true }; change.add(code); }
  /** Demandes reçues par cet appareil et encore valables. */
  function demandesPour(moi) {
    return deLaCle(moi).map((code) => [code, lire(code, moi)]).filter(([, x]) => x && demandeActive(x) && x.demande.de !== moi).map(([code, x]) => ({ ...vue(code, moi), oui: Boolean(x.demande.oui) }));
  }

  function purger() {
    const maintenant = Date.now();
    for (const [code, x] of liens) if (x.fin <= maintenant) effacer(code);
  }

  /* ---------- Enregistrement ---------- */
  function reprendre(code, x) {
    if (!CODE_RE.test(code) || !x || typeof x.a !== 'string' || typeof x.b !== 'string' || liens.has(code) || change.has(code)) return;
    if (!(x.fin > Date.now())) { change.add(code); return; } // expiré : à effacer au prochain passage
    indexer(code, { a: x.a, b: x.b, theme: String(x.theme || 'libre'), fin: x.fin, demande: x.demande || null, vus: x.vus || {}, noms: Array.isArray(x.noms) && x.noms.length === 2 ? x.noms.map(String) : ['', ''] });
  }
  async function lireDistant() {
    if (lu) return;
    try {
      const r = await ctx.upstash(['HGETALL', TABLE]); // [code, valeur, code, valeur…]
      if (Array.isArray(r)) for (let i = 0; i + 1 < r.length; i += 2) { try { reprendre(r[i], JSON.parse(r[i + 1])); } catch (e) { change.add(r[i]); } }
      lu = true;
    } catch (err) { console.warn('[waxtaan] Liens : lecture Upstash impossible (' + err.message + ')'); }
  }
  async function charger() {
    if (ctx.upstashActif) return lireDistant();
    try { for (const [code, x] of Object.entries(JSON.parse(await fs.promises.readFile(FICHIER, 'utf8')))) reprendre(code, x); }
    catch (err) { if (err.code !== 'ENOENT') console.warn('[waxtaan] Liens : fichier illisible (' + err.message + ')'); }
  }
  let enCours = Promise.resolve();
  function enregistrer() {
    enCours = enCours.then(async () => {
      await lireDistant();
      if (!change.size) return;
      const lot = [...change];
      change.clear();
      try {
        if (ctx.upstashActif) {
          for (let i = 0; i < lot.length; i += 500) {
            const poser = []; const oter = [];
            for (const code of lot.slice(i, i + 500)) { const x = liens.get(code); if (x) poser.push(code, JSON.stringify(x)); else oter.push(code); }
            if (poser.length) await ctx.upstash(['HSET', TABLE, ...poser]);
            if (oter.length) await ctx.upstash(['HDEL', TABLE, ...oter]);
          }
        } else {
          await fs.promises.mkdir(path.dirname(FICHIER), { recursive: true });
          await fs.promises.writeFile(FICHIER + '.tmp', JSON.stringify(Object.fromEntries(liens)));
          await fs.promises.rename(FICHIER + '.tmp', FICHIER);
        }
      } catch (err) {
        for (const code of lot) change.add(code); // on réessaiera au prochain passage
        console.warn('[waxtaan] Liens : enregistrement impossible (' + err.message + ')');
      }
    });
    return enCours;
  }
  const passage = setInterval(() => { purger(); enregistrer(); }, LOT_MS);
  if (passage.unref) passage.unref();

  return {
    creer, lire, pseudos, vue, nomsDe: (cle) => deLaCle(cle).map((code) => pseudos(liens.get(code), cle).lui), demander, retourner, demandesPour, autre, effacer, charger, enregistrer,
    effacerEntre(a, b) { const code = entre(a, b); if (code) effacer(code); },
    effacerDe(cle) { for (const code of deLaCle(cle)) effacer(code); },
    taille: () => liens.size
  };
};
