/**
 * WAXTAAN : tableau de bord d'administration (/admin)
 * ------------------------------------------------------------
 * - Connexion avec ADMIN_KEY (variable Render, 12 caractères au minimum), session de 12 h dans un cookie.
 * - Statistiques : uniquement des totaux par jour. Aucun message, aucune adresse IP, aucun identifiant.
 *   Les connexions à cette page sont notées (heure, navigateur), pour repérer un accès inconnu.
 *   Les visiteurs uniques sont estimés avec une grille de bits : on ne peut pas en retrouver une personne.
 * - Réglages (pause, salons, annonce, soirée, filtre) appliqués tout de suite, sans redémarrage.
 * - Enregistré dans data/tableau.json, et dans Upstash si configuré (sinon perdu à chaque déploiement Render).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const SESSION_MS = 12 * 3600 * 1000;
const JOURS_MAX = 90;
const BITS = 65536; // grille des visiteurs du jour (8 Ko)
const CLE_DISTANTE = 'waxtaan:tableau';
const DEFINITIF_H = 876000; // 100 ans : sans fin, sauf si l'équipe lève la suspension
const DUREES = { 2: '2 h', 24: '24 h', 168: '7 jours', [DEFINITIF_H]: 'définitivement' };
// Icônes Lucide (licence ISC), intégrées : la page ne charge rien d'extérieur.
const ICONES = {
  "layout-dashboard": "<rect width=\"7\" height=\"9\" x=\"3\" y=\"3\" rx=\"1\" /><rect width=\"7\" height=\"5\" x=\"14\" y=\"3\" rx=\"1\" /><rect width=\"7\" height=\"9\" x=\"14\" y=\"12\" rx=\"1\" /><rect width=\"7\" height=\"5\" x=\"3\" y=\"16\" rx=\"1\" />",
  "flag": "<path d=\"M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z\" /><line x1=\"4\" x2=\"4\" y1=\"22\" y2=\"15\" />",
  "messages-square": "<path d=\"M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z\" /><path d=\"M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1\" />",
  "chart-column": "<path d=\"M3 3v16a2 2 0 0 0 2 2h16\" /><path d=\"M18 17V9\" /><path d=\"M13 17V5\" /><path d=\"M8 17v-3\" />",
  "ban": "<circle cx=\"12\" cy=\"12\" r=\"10\" /><path d=\"m4.9 4.9 14.2 14.2\" />",
  "lightbulb": "<path d=\"M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5\" /><path d=\"M9 18h6\" /><path d=\"M10 22h4\" />",
  "sliders-horizontal": "<line x1=\"21\" x2=\"14\" y1=\"4\" y2=\"4\" /><line x1=\"10\" x2=\"3\" y1=\"4\" y2=\"4\" /><line x1=\"21\" x2=\"12\" y1=\"12\" y2=\"12\" /><line x1=\"8\" x2=\"3\" y1=\"12\" y2=\"12\" /><line x1=\"21\" x2=\"16\" y1=\"20\" y2=\"20\" /><line x1=\"12\" x2=\"3\" y1=\"20\" y2=\"20\" /><line x1=\"14\" x2=\"14\" y1=\"2\" y2=\"6\" /><line x1=\"8\" x2=\"8\" y1=\"10\" y2=\"14\" /><line x1=\"16\" x2=\"16\" y1=\"18\" y2=\"22\" />",
  "server": "<rect width=\"20\" height=\"8\" x=\"2\" y=\"2\" rx=\"2\" ry=\"2\" /><rect width=\"20\" height=\"8\" x=\"2\" y=\"14\" rx=\"2\" ry=\"2\" /><line x1=\"6\" x2=\"6.01\" y1=\"6\" y2=\"6\" /><line x1=\"6\" x2=\"6.01\" y1=\"18\" y2=\"18\" />",
  "log-out": "<path d=\"M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4\" /><polyline points=\"16 17 21 12 16 7\" /><line x1=\"21\" x2=\"9\" y1=\"12\" y2=\"12\" />",
  "ellipsis": "<circle cx=\"12\" cy=\"12\" r=\"1\" /><circle cx=\"19\" cy=\"12\" r=\"1\" /><circle cx=\"5\" cy=\"12\" r=\"1\" />",
  "shield-check": "<path d=\"M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z\" /><path d=\"m9 12 2 2 4-4\" />",
  "download": "<path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\" /><polyline points=\"7 10 12 15 17 10\" /><line x1=\"12\" x2=\"12\" y1=\"15\" y2=\"3\" />"
};
const definitif = (fin) => fin - Date.now() > DEFINITIF_H * 1800000;

module.exports = function creerAdmin(ctx) {
  const { cleAdmin, sel, echapper: e } = ctx;
  const FICHIER = process.env.TABLEAU_FILE || path.join(__dirname, 'data', 'tableau.json');
  const demarrage = Date.now();

  /* ---------- État enregistré ---------- */
  const reglages = {
    pause: false, pauseTexte: '', fermes: [], annonce: null,
    soiree: null, // null = programme habituel ; { mode: 'on' | 'off', fin } = forcée ou arrêtée jusqu'à `fin`
    filtreMots: true, filtreContacts: true, expressions: [], alertes: true,
    causerieMax: 10 // 5, 8 ou 10 personnes par groupe
  };
  let jours = {};   // 'AAAA-MM-JJ' -> totaux
  let journal = []; // { t, texte } : actions de l'administrateur
  let grille = Buffer.alloc(BITS / 8);
  let grilleJour = '';
  let modifie = false;
  let connexions = [];              // { t, nav } : ouvertures de session, les 20 dernières
  let echecs = { n: 0, t: 0 };      // mauvaises clés depuis le démarrage
  const mesures = [];               // { t, n } : connectés, une mesure par minute, 3 h, en mémoire vive
  const charge = { cpu: 0, usage: process.cpuUsage(), t: Date.now() };
  const minutes = [0, 0];           // messages : minute en cours, minute précédente
  let minute = 0;
  let distantLu = false;

  const cleJour = (t = Date.now()) => new Date(t).toISOString().slice(0, 10); // UTC = heure du Sénégal
  function jourVide() {
    return { vis: 0, pic: 0, picH: 0, disc: 0, msg: 0, conf: 0, cz: 0, retr: 0, sig: 0, ban: 0, sugg: 0, filtre: 0, dureeS: 0, dureeN: 0, heures: Array(24).fill(0), themes: {},
      attS: 0, attN: 0, lc: 0, ld: 0, hd: Array(24).fill(0), czt: {}, jt: {}, mo: {} };
  }
  function aujourdhui() {
    const k = cleJour();
    if (!jours[k]) {
      jours[k] = jourVide();
      for (const vieux of Object.keys(jours).sort().slice(0, -JOURS_MAX)) delete jours[vieux];
    }
    if (grilleJour !== k) { grille = Buffer.alloc(BITS / 8); grilleJour = k; }
    return jours[k];
  }
  function tournerMinute() {
    const m = Math.floor(Date.now() / 60000);
    if (m !== minute) { minutes[1] = m === minute + 1 ? minutes[0] : 0; minutes[0] = 0; minute = m; }
  }
  const messagesMinute = () => { tournerMinute(); return minutes[1]; };
  function noter(nom, n = 1) {
    const j = aujourdhui();
    j[nom] += n; modifie = true;
    if (nom === 'disc') j.hd[new Date().getUTCHours()] += n;
    if (nom === 'msg') { tournerMinute(); minutes[0] += n; }
  }
  /** Totaux par catégorie : czt (thèmes de Causerie), jt (jeux), mo (motifs de signalement). */
  function noterDans(champ, cle) { const o = aujourdhui()[champ]; o[cle] = (o[cle] || 0) + 1; modifie = true; }
  /** Temps passé à attendre quelqu'un, au plus 10 min compté. */
  function noterAttente(ms) { if (!(ms >= 0)) return; const j = aujourdhui(); j.attS += Math.min(600, ms / 1000); j.attS = Math.round(j.attS * 10) / 10; j.attN += 1; modifie = true; }
  function noterTheme(theme) { const j = aujourdhui(); j.themes[theme] = (j.themes[theme] || 0) + 1; modifie = true; }
  function noterDuree(debut) {
    const s = Math.round((Date.now() - debut) / 1000);
    if (!(s >= 0 && s < 86400)) return;
    const j = aujourdhui(); j.dureeS += s; j.dureeN += 1; modifie = true;
  }
  /** Compte un appareil une seule fois par jour, sans garder d'identifiant : seul un bit d'une grille partagée est allumé. */
  function noterVisiteur(identifiant) {
    const j = aujourdhui();
    const h = crypto.createHmac('sha256', sel).update(grilleJour + ':' + identifiant).digest();
    const bit = h.readUInt32BE(0) % BITS;
    const masque = 1 << (bit & 7);
    if (grille[bit >> 3] & masque) return;
    grille[bit >> 3] |= masque;
    let vides = 0;
    for (const o of grille) { let v = ~o & 255; while (v) { vides += v & 1; v >>= 1; } }
    j.vis = Math.max(j.vis, Math.round(-BITS * Math.log(Math.max(1, vides) / BITS)));
    modifie = true;
  }
  function releverPic() {
    const n = ctx.enLigne();
    const j = aujourdhui();
    const h = new Date().getUTCHours();
    if (n > j.heures[h]) { j.heures[h] = n; modifie = true; }
    if (n > j.pic) { j.pic = n; j.picH = Date.now(); modifie = true; }
    const t = Date.now();
    const derniere = mesures[mesures.length - 1];
    if (!derniere || t - derniere.t > 59000) {
      mesures.push({ t, n });
      if (mesures.length > 180) mesures.shift();
      const u = process.cpuUsage(charge.usage);
      if (t - charge.t > 5000) { charge.cpu = Math.round((u.user + u.system) / 10 / (t - charge.t)); charge.usage = process.cpuUsage(); charge.t = t; }
    }
  }
  setInterval(releverPic, 20000);

  function noterAction(texte) {
    journal.unshift({ t: Date.now(), texte });
    if (journal.length > 60) journal.length = 60;
    modifie = true;
    enregistrer();
  }

  /* ---------- Enregistrement ---------- */
  function charger(brut) {
    const d = JSON.parse(brut);
    if (!d || typeof d !== 'object') return;
    for (const [k, v] of Object.entries(d.jours || {})) if (/^\d{4}-\d\d-\d\d$/.test(k)) jours[k] = Object.assign(jourVide(), v);
    if (d.reglages) for (const k of Object.keys(reglages)) if (k in d.reglages) reglages[k] = d.reglages[k];
    if (Array.isArray(d.journal)) journal = d.journal.slice(0, 60);
    if (Array.isArray(d.connexions)) connexions = d.connexions.slice(0, 20);
    if (d.grilleJour === cleJour() && typeof d.grille === 'string') {
      const g = Buffer.from(d.grille, 'base64');
      if (g.length === BITS / 8) { grille = g; grilleJour = d.grilleJour; }
    }
  }
  const serialiser = () => JSON.stringify({ maj: Date.now(), jours, reglages, journal, connexions, grilleJour, grille: grille.toString('base64') });
  async function demarrer() {
    let local = null;
    let distant = null;
    try { local = await fs.promises.readFile(FICHIER, 'utf8'); } catch (err) { /* premier démarrage */ }
    if (ctx.upstashActif) {
      try { distant = await ctx.upstash(['GET', CLE_DISTANTE]); distantLu = true; }
      catch (err) { console.warn('[waxtaan] Tableau de bord : lecture Upstash impossible (' + err.message + ')'); }
    }
    const date = (b) => { try { return JSON.parse(b).maj || 0; } catch (err) { return 0; } };
    const choix = date(distant) >= date(local) ? distant : local;
    if (choix) { try { charger(choix); } catch (err) { console.warn('[waxtaan] Tableau de bord illisible : ' + err.message); } }
    aujourdhui();
  }
  let ecriture = Promise.resolve();
  function enregistrer() {
    if (!modifie) return ecriture;
    modifie = false;
    const json = serialiser();
    ecriture = ecriture.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(FICHIER), { recursive: true });
        await fs.promises.writeFile(FICHIER + '.tmp', json);
        await fs.promises.rename(FICHIER + '.tmp', FICHIER);
      } catch (err) { console.warn('[waxtaan] Tableau de bord : écriture impossible (' + err.message + ')'); }
      if (ctx.upstashActif && distantLu) {
        try { await ctx.upstash(['SET', CLE_DISTANTE, json]); }
        catch (err) { modifie = true; console.warn('[waxtaan] Tableau de bord : écriture Upstash impossible (' + err.message + ')'); }
      }
    });
    return ecriture;
  }
  setInterval(enregistrer, 2 * 60 * 1000);

  /* ---------- État du site envoyé aux pages ---------- */
  function annonceActive() { return reglages.annonce && reglages.annonce.fin > Date.now() ? reglages.annonce : null; }
  function etatPublic() {
    const a = annonceActive();
    return { pause: reglages.pause, pauseTexte: reglages.pauseTexte, fermes: reglages.fermes, annonce: a ? { id: a.id, texte: a.texte } : null };
  }
  let dernierEtat = '';
  function diffuser() {
    const etat = etatPublic();
    const signature = JSON.stringify(etat);
    if (signature === dernierEtat) return;
    dernierEtat = signature;
    ctx.io.emit('etat_site', etat);
  }
  setInterval(diffuser, 15000); // fin d'une annonce
  const ferme = (salon) => reglages.fermes.includes(salon);
  function soireeForcee() {
    if (reglages.soiree && reglages.soiree.fin <= Date.now()) reglages.soiree = null;
    return reglages.soiree;
  }
  /** Expressions ajoutées dans les réglages, comparées au texte simplifié (sans accents ni ponctuation). */
  function expressionAjoutee(simple) {
    return reglages.expressions.some((x) => (' ' + simple + ' ').includes(' ' + x.simple + ' '));
  }
  /** E-mail pour un signalement grave : le motif seulement, jamais les messages ; au plus un toutes les 5 minutes. */
  let derniereAlerte = 0;
  function alerter(motif, libelle) {
    if (!reglages.alertes || !['mineur', 'sexuel', 'harcelement'].includes(motif) || Date.now() - derniereAlerte < 5 * 60 * 1000) return;
    derniereAlerte = Date.now();
    const n = ctx.rapports.filter((r) => r.statut === 'en attente').length;
    ctx.envoyerEmail('[Waxtaan] Signalement : ' + libelle, 'Un signalement attend ta décision.\nMotif : ' + libelle + '\nÀ traiter : ' + n + '\n\nOuvre /admin sur ton serveur pour voir les messages et décider.');
  }

  /* ---------- Connexion ---------- */
  const sessions = new Map(); // hash du jeton -> { fin, csrf }
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
  function session(req) {
    const m = /(?:^|;\s*)wx_admin=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    const s = m && sessions.get(hash(m[1]));
    return s && s.fin > Date.now() ? s : null;
  }
  function cookie(req, res, valeur, duree) {
    const https = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `wx_admin=${valeur}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${duree}${https}`);
  }
  /** « Chrome sur Windows » : de quoi reconnaître un appareil, sans adresse ni identifiant. */
  function navigateur(req) {
    const u = String(req.headers['user-agent'] || '');
    const n = /Edg\//.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung Internet' : /Firefox|FxiOS/.test(u) ? 'Firefox' : /Chrome|CriOS/.test(u) ? 'Chrome' : /Safari/.test(u) ? 'Safari' : 'Navigateur inconnu';
    const a = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Windows/.test(u) ? 'Windows' : /Mac OS/.test(u) ? 'Mac' : /Linux/.test(u) ? 'Linux' : '';
    return n + (a ? ' sur ' + a : '');
  }
  const mauvaiseCle = () => { echecs = { n: echecs.n + 1, t: Date.now() }; return pageConnexion('Clé incorrecte, ou trop d’essais. Après 8 erreurs, attends 15 minutes.'); };
  function ouvrirSession(req, res) {
    for (const [k, s] of sessions) if (s.fin <= Date.now()) sessions.delete(k);
    const jeton = crypto.randomBytes(32).toString('hex');
    const nav = navigateur(req);
    connexions.unshift({ t: Date.now(), nav });
    if (connexions.length > 20) connexions.length = 20;
    modifie = true;
    enregistrer();
    sessions.set(hash(jeton), { debut: Date.now(), nav, fin: Date.now() + SESSION_MS, csrf: crypto.randomBytes(16).toString('hex') });
    cookie(req, res, jeton, SESSION_MS / 1000);
  }

  /* ---------- Mise en forme ---------- */
  const nb = (n) => Number(n || 0).toLocaleString('fr-FR').replace(/\u202f/g, '\u00a0');
  const deux = (n) => String(n).padStart(2, '0');
  const heure = (t) => { const d = new Date(t); return deux(d.getUTCHours()) + ':' + deux(d.getUTCMinutes()); };
  const dateHeure = (t) => { const d = new Date(t); return deux(d.getUTCDate()) + '/' + deux(d.getUTCMonth() + 1) + ' à ' + heure(t); };
  const duree = (s) => (s < 60 ? Math.round(s) + ' s' : s < 3600 ? Math.floor(s / 60) + ' min' + (s < 600 && Math.round(s % 60) ? ' ' + deux(Math.round(s % 60) % 60) : '') : s < 172800 ? Math.floor(s / 3600) + ' h ' + deux(Math.floor(s % 3600 / 60)) : Math.floor(s / 86400) + ' jours');
  const ilya = (t) => 'il y a ' + duree(Math.max(0, (Date.now() - t) / 1000));
  const moyenne = (j) => (j.dureeN ? duree(j.dureeS / j.dureeN) : '–');
  const jourCourt = (k) => k.slice(8, 10) + '/' + k.slice(5, 7);
  const SEMAINE = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
  const rangJour = (k) => (new Date(k + 'T12:00:00Z').getUTCDay() + 6) % 7;
  const pc = (a, b) => (b ? Math.round(a * 100 / b) : 0);
  const pluriel = (n, mot) => nb(n) + ' ' + mot + (n > 1 ? 's' : '');
  const ico = (nom) => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONES[nom] || ''}</svg>`;
  const tuile = (titre, valeur, note, cle) => `<div class="tuile"><span>${titre}</span><b${cle ? ` data-d="${cle}"` : ''}>${valeur}</b>${note ? `<small>${note}</small>` : ''}</div>`;
  const carte = (titre, corps, note = '', classe = '') => `<section class="carte ${classe}"><div class="ct"><h2>${titre}</h2>${note ? `<small>${note}</small>` : ''}</div>${corps}</section>`;
  const vide = (texte) => `<p class="vide">${texte}</p>`;

  /** Maximum « rond » d'un axe : 1, 2 ou 5 fois une puissance de dix. */
  function plafond(v) {
    if (v <= 4) return 4;
    const p = 10 ** Math.floor(Math.log10(v));
    return [1, 2, 4, 5, 10].map((x) => x * p).find((x) => x >= v);
  }
  /** Barres en HTML : elles gardent un texte lisible sur téléphone. Valeur exacte au survol ou au toucher. */
  function barres(points, { unite = '', courant = -1, dire = nb } = {}) {
    const max = plafond(Math.max(0, ...points.map((p) => p.v)));
    const tous = Math.ceil(points.length / 6);
    return `<div class="g"><div class="gy" aria-hidden="true"><span>${dire(max)}</span><span>${dire(max / 2)}</span><span>0</span></div><div class="gz"><div class="gb">${points.map((p, i) => `<i class="${i === courant ? 'ici' : ''}" data-t="${e(p.nom + ' : ' + dire(p.v) + (unite ? ' ' + unite : ''))}"><b style="height:${p.v ? Math.max(1.5, p.v * 100 / max).toFixed(1) : 0}%"></b></i>`).join('')}</div><div class="gx" aria-hidden="true">${points.map((p, i) => `<span>${i % tous === 0 ? e(p.court) : ''}</span>`).join('')}</div></div></div>`;
  }
  /** Liste classée : nom, barre, valeur. */
  function classement(lignes, texteVide) {
    if (!lignes.length) return vide(texteVide);
    const max = Math.max(...lignes.map((l) => l[1]), 1);
    const total = lignes.reduce((t, l) => t + l[1], 0) || 1;
    return `<ol class="rang">${lignes.map(([nom, n]) => `<li><span>${e(nom)}</span><em><b style="width:${(n * 100 / max).toFixed(1)}%"></b></em><strong>${nb(n)}</strong><small>${pc(n, total)} %</small></li>`).join('')}</ol>`;
  }
  const trier = (o, nom) => Object.entries(o).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => [nom(k), n]);
  /** Tableau semaine × heure : plus la case est claire, plus il y a de monde. */
  function semaine(cles) {
    const t = Array.from({ length: 7 }, () => Array(24).fill(0));
    const n = Array.from({ length: 7 }, () => Array(24).fill(0));
    const maintenant = new Date().getUTCHours();
    for (const k of cles) { const r = rangJour(k); jours[k].heures.forEach((v, h) => { if (k === cleJour() && h > maintenant) return; n[r][h] += 1; t[r][h] += v; }); }
    let max = 0; let fort = null;
    t.forEach((l, r) => l.forEach((v, h) => { l[h] = n[r][h] ? v / n[r][h] : 0; if (l[h] > max) { max = l[h]; fort = [r, h]; } }));
    const LONGS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
    if (!max) return vide('Pas encore assez de données.');
    return `<p>Le plus de monde : <b class="fort">${LONGS[fort[0]]} vers ${fort[1]} h</b>. Le bon moment pour déployer est une case sombre.</p><div class="chaleur">${t.map((l, r) => `<span>${SEMAINE[r]}</span>${l.map((v, h) => `<i data-t="${LONGS[r]} ${h} h : ${n[r][h] ? nb(Math.round(v)) + ' au plus haut, en moyenne' : 'pas encore de mesure'}" style="--o:${(v / max).toFixed(2)}"></i>`).join('')}`).join('')}<span></span>${Array.from({ length: 24 }, (_, h) => `<small>${h % 6 === 0 ? h + ' h' : ''}</small>`).join('')}</div>`;
  }
  /** Connectés des 3 dernières heures, une mesure par minute. */
  function trace() {
    const l = mesures.slice(-180);
    if (l.length < 2) return { d: '', a: '', max: 4 };
    const max = plafond(Math.max(...l.map((m) => m.n)));
    const p = l.map((m, i) => (i * 100 / (l.length - 1)).toFixed(2) + ' ' + (100 - m.n * 100 / max).toFixed(2));
    return { d: 'M' + p.join('L'), a: 'M' + p.join('L') + 'L100 100L0 100Z', max };
  }

  const PAGES = [
    ['', 'Vue d’ensemble', 'layout-dashboard', 'Accueil'], ['signalements', 'Signalements', 'flag', 'Signalés'], ['salons', 'Salons et Causerie', 'messages-square', 'Salons'], ['statistiques', 'Statistiques', 'chart-column', 'Chiffres'],
    ['suspensions', 'Suspensions', 'ban'], ['suggestions', 'Suggestions', 'lightbulb'], ['reglages', 'Réglages', 'sliders-horizontal'], ['systeme', 'Système et accès', 'server']
  ];
  const STYLE = `
:root{--fond:#090d0c;--s1:#101614;--s2:#171f1c;--s3:#1f2926;--bord:#212c28;--texte:#f1f5f3;--doux:#a8b4af;--pale:#84918c;--vert:#34d399;--serie:#1fa97a;--or:#fbbf24;--rouge:#fb7185}
*{box-sizing:border-box}html{color-scheme:dark;-webkit-text-size-adjust:100%}body{margin:0;background:var(--fond);color:var(--texte);font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
body::before{content:"";position:fixed;z-index:9;inset:0 0 auto;height:3px;background:linear-gradient(90deg,#10b981 33.3%,#fbbf24 0 66.6%,#e11d48 0)}
a{color:var(--vert)}h1{font-size:25px;line-height:1.2;letter-spacing:-.02em;margin:0;text-wrap:balance}h2{font-size:15px;font-weight:650;margin:0}p{margin:0 0 10px;color:var(--doux);text-wrap:pretty}small{color:var(--pale);font-size:13px}form{margin:0}.fort{color:#fff}
.ico{width:19px;height:19px;flex:none}
.page{display:grid;grid-template-columns:248px minmax(0,1fr);min-height:100vh}
.cote{border-right:1px solid var(--bord);padding:24px 14px 16px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:3px;overflow:auto}
.marque{display:flex;align-items:center;gap:10px;padding:0 10px 20px;font-size:18px;font-weight:700;letter-spacing:-.02em}.marque i{display:grid;place-items:center;width:32px;height:32px;border-radius:10px;background:#10b981;color:#04130e;font-style:normal;font-weight:800;font-size:17px}.marque small{display:block;font-weight:500;letter-spacing:0;line-height:1.2}
.cote a,.plus a{display:flex;align-items:center;gap:11px;padding:10px 12px;border-radius:12px;color:var(--doux);text-decoration:none;font-weight:500}.cote a:hover,.plus a:hover{background:var(--s1);color:#fff}.cote a[aria-current],.plus a[aria-current]{background:var(--s3);color:#fff}.cote a[aria-current] .ico{color:var(--vert)}.cote a>:last-child:not(.nom){margin-left:auto}
.pastille{background:#e11d48;color:#fff;font-size:12px;font-weight:700;border-radius:99px;padding:1px 8px;font-variant-numeric:tabular-nums}.pastille[hidden]{display:none}.cote form{margin-top:auto;padding-top:12px}.cote form button{width:100%;display:flex;align-items:center;justify-content:center;gap:9px}
main{padding:30px 34px 60px;max-width:1180px;width:100%}.tete{display:flex;justify-content:space-between;align-items:center;gap:14px;margin-bottom:22px;flex-wrap:wrap}.vif{display:inline-flex;align-items:center;gap:8px;color:var(--doux);font-size:13.5px}.vif::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--vert)}.vif.arret::before{background:var(--or)}
.tuiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:16px}
.tuile,.carte{background:var(--s1);border:1px solid var(--bord);border-radius:18px;padding:18px 20px}.tuile{display:flex;flex-direction:column}.tuile>span{color:var(--doux);font-size:13.5px}.tuile>b{font-size:32px;font-weight:700;letter-spacing:-.03em;line-height:1.25;color:#fff}.tuile small{margin-top:2px}.hausse{color:#6ee7b7}.baisse{color:#fda4af}
.carte{margin-bottom:16px;min-width:0}.ct{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:14px}.deux{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,350px),1fr));gap:16px;margin-bottom:16px}.deux>.carte{margin:0}
.alertes{display:grid;gap:8px;margin-bottom:16px}.al{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;border-radius:14px;background:#1c160a;border:1px solid #4d3a10}.al p{margin:0;color:#fdeec5;flex:1 1 220px}.al .ico{color:var(--or)}.al.bien{background:#0c1c16;border-color:#174233}.al.bien p{color:#c9f2e0}.al.bien .ico{color:var(--vert)}
.defile{overflow-x:auto}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:10px;border-bottom:1px solid var(--bord);white-space:nowrap}th:first-child,td:first-child{text-align:left}th{color:var(--pale);font-weight:500;font-size:13px}tr:last-child td{border:0}
button,.bouton{font:inherit;font-weight:600;padding:9px 16px;min-height:42px;border-radius:99px;border:1px solid #33413c;background:var(--s2);color:var(--texte);cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:8px}
button:hover,.bouton:hover{background:var(--s3)}button.v,.bouton.v{background:#10b981;border-color:#10b981;color:#04130e}button.v:hover{background:#34d399}button.r{background:#be123c;border-color:#be123c;color:#fff}button.r:hover{background:#e11d48}button.p,.bouton.p{padding:5px 13px;min-height:36px;font-size:14px}
:focus-visible{outline:2px solid var(--vert);outline-offset:2px}.act{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;align-items:center}
input,select,textarea{font:inherit;color:#fff;background:var(--fond);border:1px solid #33413c;border-radius:12px;padding:9px 12px;min-height:42px;max-width:100%}textarea{width:100%;min-height:76px;resize:vertical}label{display:block;margin-bottom:12px;color:var(--doux)}label input:not([type=checkbox]),label select,label textarea{display:block;width:100%;margin-top:5px}input[type=checkbox]{width:20px;height:20px;min-height:0;margin:0;accent-color:#10b981;flex:none}
.filtres{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}.filtres a{padding:7px 14px;border-radius:99px;border:1px solid var(--bord);color:var(--doux);text-decoration:none;font-weight:500;font-size:14px}.filtres a:hover{background:var(--s2);color:#fff}.filtres a[aria-current]{background:#e7efeb;border-color:#e7efeb;color:#0b1512}.filtres a small{color:inherit;opacity:.75}
.lot{position:sticky;top:12px;z-index:3;display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px 14px;margin-bottom:16px;border-radius:16px;background:var(--s3);border:1px solid #33413c}.lot label{display:flex;align-items:center;gap:10px;margin:0 auto 0 0;color:#fff;font-weight:600}.lot select{min-height:36px;padding:5px 10px}
.sig .ct{justify-content:flex-start;align-items:center;margin-bottom:6px}.sig .ct .etat{margin-left:auto}.sig>p{margin-bottom:12px}
.fil{max-height:340px;overflow:auto;padding:4px 0;display:flex;flex-direction:column;gap:6px}.m{max-width:86%;align-self:flex-start;padding:8px 12px;border-radius:14px 14px 14px 5px;background:var(--s2);overflow-wrap:anywhere}.m.x{align-self:flex-end;border-radius:14px 14px 5px 14px;background:#35131f}.m b{display:block;color:var(--pale);font-weight:600;font-size:12px}.m.x b{color:#fda4af}
.etat{font-size:13px;font-weight:600;padding:3px 11px;border-radius:99px;background:var(--s3);color:#c9d3cf;white-space:nowrap}.etat.att{background:#42300a;color:#fcd34d}.etat.rouge{background:#471123;color:#fda4af}.etat.vert{background:#0f3d2d;color:#6ee7b7}
.ligne{display:flex;justify-content:space-between;gap:14px;align-items:center;padding:12px 0;border-top:1px solid var(--bord)}.ligne:first-child,.ct+.ligne{border:0;padding-top:0}.ligne:last-child{padding-bottom:0}.ligne p{margin:2px 0 0}.ligne>:first-child{min-width:0;flex:1}.ligne>small{white-space:nowrap}.ligne.haut{align-items:flex-start}
.paires{display:grid;gap:0;margin:0}.paires div{display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-top:1px solid var(--bord)}.paires div:first-child{border:0;padding-top:0}.paires dt{color:var(--doux)}.paires dd{margin:0;font-weight:600;font-variant-numeric:tabular-nums;text-align:right}
.g{display:grid;grid-template-columns:auto minmax(0,1fr);gap:0 10px}.gy{display:flex;flex-direction:column;justify-content:space-between;height:170px;margin:-8px 0;height:186px;color:var(--pale);font-size:12px;text-align:right;font-variant-numeric:tabular-nums;line-height:16px}.gb{display:flex;align-items:stretch;gap:2px;height:170px;border-bottom:1px solid #33413c;background:linear-gradient(var(--bord),var(--bord)) 0 0/100% 1px no-repeat,linear-gradient(var(--bord),var(--bord)) 0 50%/100% 1px no-repeat}
.gb i{flex:1;min-width:0;display:flex;align-items:flex-end;justify-content:center}.gb b{display:block;width:100%;max-width:26px;border-radius:4px 4px 0 0;background:var(--serie)}.gb .ici b{background:#6ee7b7}.gb i:hover b{background:#a7f3d0}.gx{display:flex;gap:2px;margin-top:6px}.gx span{flex:1;min-width:0;color:var(--pale);font-size:12px;white-space:nowrap;display:flex;justify-content:center;overflow:visible}
.courbe{position:relative;height:170px;border-bottom:1px solid #33413c;background:linear-gradient(var(--bord),var(--bord)) 0 0/100% 1px no-repeat,linear-gradient(var(--bord),var(--bord)) 0 50%/100% 1px no-repeat}.courbe svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}.courbe .l{fill:none;stroke:var(--vert);stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round}.courbe .a{fill:rgba(52,211,153,.12)}.bornes{display:flex;justify-content:space-between;margin-top:6px;color:var(--pale);font-size:12px}
.rang{list-style:none;margin:0;padding:0;display:grid;gap:11px}.rang li{display:grid;grid-template-columns:minmax(0,1fr) auto 44px;gap:3px 10px;align-items:baseline}.rang em{grid-column:1/-1;grid-row:2;height:6px;border-radius:4px;background:var(--s2)}.rang em b{display:block;height:100%;min-width:3px;border-radius:4px;background:var(--serie)}.rang strong{font-variant-numeric:tabular-nums}.rang small{text-align:right;font-variant-numeric:tabular-nums}
.chaleur{display:grid;grid-template-columns:34px repeat(24,minmax(0,1fr));gap:2px;align-items:center}.chaleur span{color:var(--pale);font-size:12px}.chaleur i{height:22px;border-radius:4px;background:color-mix(in srgb,#6ee7b7 calc(var(--o)*100%),#17221e)}.chaleur i:hover{outline:2px solid #fff}.chaleur small{font-size:12px;white-space:nowrap;overflow:visible}
.inter{width:50px;min-height:30px;height:30px;padding:3px;border-radius:99px;background:#38453f;border:0;justify-content:flex-start}.inter::before{content:"";width:24px;height:24px;border-radius:50%;background:#fff}.inter[aria-checked=true]{background:#10b981;justify-content:flex-end}.seg{display:inline-flex;gap:4px;padding:4px;border-radius:99px;background:var(--fond);border:1px solid var(--bord)}.seg button{border:0;background:none;min-height:36px;padding:5px 15px}.seg button.v{background:#10b981}
details>summary{cursor:pointer;color:var(--doux);font-weight:500;padding:4px 0}details[open]>summary{margin-bottom:10px}.vide{padding:26px 10px;text-align:center;color:var(--pale);margin:0}
.tip{position:fixed;z-index:20;pointer-events:none;padding:7px 11px;border-radius:10px;background:#f1f5f3;color:#0b1512;font-size:13px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,.5);max-width:240px}.tip[hidden]{display:none}
.connexion{max-width:390px;margin:14vh auto 0;padding:0 20px}.connexion .marque{padding:0 0 24px}.connexion h1{margin-bottom:8px}.connexion button{width:100%}
.bas{display:none}
@media(max-width:860px){.page{display:block}.cote{display:none}main{padding:22px 16px 110px}h1{font-size:22px}.tuiles{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.tuile{padding:14px 15px}.tuile>b{font-size:27px}.carte{padding:16px 15px;border-radius:16px}
.bas{display:flex;position:fixed;z-index:8;inset:auto 0 0;background:#0d1311;border-top:1px solid var(--bord);padding:6px 6px calc(6px + env(safe-area-inset-bottom))}.bas>a,.bas summary{flex:1;position:relative;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px 2px;border-radius:12px;color:var(--pale);text-decoration:none;font-size:12px;font-weight:500;list-style:none;margin:0!important}.bas summary::-webkit-details-marker{display:none}.bas details{flex:1}.bas [aria-current]{color:#fff}.bas>a[aria-current] .ico,.bas details[data-ici] .ico{color:var(--vert)}.bas .pastille{position:absolute;top:0;left:calc(50% + 6px);padding:0 6px;font-size:11px}
.plus{position:absolute;right:10px;bottom:calc(100% + 10px);width:min(280px,calc(100vw - 20px));padding:8px;border-radius:18px;background:var(--s1);border:1px solid #33413c;box-shadow:0 18px 50px rgba(0,0,0,.6)}.plus .ico{color:inherit!important}.plus button{width:100%;margin-top:6px}.lot{top:8px}.lot label{flex:1 0 100%}.chaleur{gap:1px;grid-template-columns:28px repeat(24,minmax(0,1fr))}.chaleur i{border-radius:2px}
.t-salons th:nth-child(5),.t-salons td:nth-child(5){display:none}.t-salons td:first-child{white-space:normal}th,td{padding:10px 4px;font-size:14px}th{font-size:12px}td button.p{padding:5px 10px;font-size:13px}th:first-child,td:first-child{padding-left:0}th:last-child,td:last-child{padding-right:0}}
@media(prefers-reduced-motion:no-preference){button,.bouton,.cote a{transition:background .15s}}`;

  function entetes(res, nonce) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'${nonce ? `; script-src 'nonce-${nonce}'` : ''}`);
  }
  const MARQUE = '<div class="marque"><i>W</i><div>Waxtaan<small>Administration</small></div></div>';
  const tete = (titre) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="theme-color" content="#090d0c"><title>${titre} · Waxtaan admin</title><style>${STYLE}</style></head><body>`;
  function pageConnexion(message) {
    return tete('Connexion') + `<div class="connexion">${MARQUE}${cleAdmin.length < 12
      ? '<h1>Accès non configuré</h1><p>Sur Render, ajoute la variable ADMIN_KEY (12 caractères au minimum), puis redéploie.</p>'
      : `<h1>Connexion</h1><p>Entre ta clé d’administration.</p>${message ? `<div class="alertes"><div class="al">${ico('flag')}<p role="alert">${message}</p></div></div>` : ''}<form method="post" action="/admin/connexion"><label>Clé<input type="password" name="key" autocomplete="current-password" required autofocus></label><button class="v">Se connecter</button></form>`}</div></body></html>`;
  }
  const SCRIPT = `const $$=s=>document.querySelectorAll(s);
const maj=async()=>{if(document.hidden)return;try{const r=await fetch('/admin/direct');if(r.status===401){location.href='/admin';return}const d=await r.json();$$('[data-d]').forEach(x=>{const v=d[x.dataset.d];if(v===undefined)return;x.textContent=v;if(x.classList.contains('pastille'))x.hidden=v==='0'});if(d.trace)$$('[data-trace]').forEach(x=>x.setAttribute('d',d[x.dataset.trace]))}catch(e){}};setInterval(maj,5000);
document.addEventListener('submit',e=>{const b=e.submitter,q=(b&&b.dataset.confirme)||e.target.dataset.confirme;if(e.target.id==='lot'&&!document.querySelector('[form=lot][name=ids]:checked')){e.preventDefault();alert('Coche d’abord au moins une ligne.');return}if(q&&!confirm(q))e.preventDefault()});
const tout=document.getElementById('tout'),cases=[...$$('[form=lot][name=ids]')];const compter=()=>{const n=cases.filter(c=>c.checked).length;document.getElementById('nb-lot').textContent=n?n+(n>1?' sélectionnés':' sélectionné'):'Tout sélectionner';tout.checked=n>0&&n===cases.length;tout.indeterminate=n>0&&n<cases.length};if(tout){tout.addEventListener('change',()=>{cases.forEach(c=>c.checked=tout.checked);compter()});cases.forEach(c=>c.addEventListener('change',compter));compter()}
const tip=document.getElementById('tip');const voir=e=>{const x=e.target.closest&&e.target.closest('[data-t]');if(!x){tip.hidden=true;return}tip.textContent=x.dataset.t;tip.hidden=false;const l=tip.offsetWidth,h=tip.offsetHeight;tip.style.left=Math.max(8,Math.min(innerWidth-l-8,e.clientX-l/2))+'px';tip.style.top=Math.max(8,e.clientY-h-14)+'px'};document.addEventListener('pointermove',voir);document.addEventListener('pointerdown',voir);addEventListener('scroll',()=>tip.hidden=true,true);
document.addEventListener('click',e=>{$$('.bas details[open]').forEach(d=>{if(!d.contains(e.target))d.open=false})});`;
  function gabarit(id, titre, corps, s, nonce) {
    const attente = ctx.rapports.filter((r) => r.statut === 'en attente').length;
    const compte = (p) => (p === 'signalements' ? `<span class="pastille" data-d="attente"${attente ? '' : ' hidden'}>${attente}</span>` : p === 'suggestions' && ctx.suggestions.length ? `<small>${ctx.suggestions.length}</small>` : '');
    const lien = ([p, nom, icone, court], bref) => `<a href="/admin${p ? '/' + p : ''}"${p === id ? ' aria-current="page"' : ''}>${ico(icone)}<span class="nom">${bref ? court : nom}</span>${compte(p)}</a>`;
    const sortir = `<form method="post" action="/admin/deconnexion"><input type="hidden" name="csrf" value="${s.csrf}"><button class="p">${ico('log-out')}Se déconnecter</button></form>`;
    return tete(titre) + `<div class="page"><nav class="cote" aria-label="Administration">${MARQUE}${PAGES.map((p) => lien(p)).join('')}${sortir}</nav><main><div class="tete"><h1>${titre}</h1><span class="vif${reglages.pause ? ' arret' : ''}">${reglages.pause ? 'En pause' : `<span><span data-d="enligne">${nb(ctx.enLigne())}</span> en ligne</span>`}</span></div>${corps}</main></div><nav class="bas" aria-label="Administration, menu mobile">${PAGES.slice(0, 4).map((p) => lien(p, true)).join('')}<details${PAGES.slice(4).some((p) => p[0] === id) ? ' data-ici' : ''}><summary>${ico('ellipsis')}Plus</summary><div class="plus">${PAGES.slice(4).map((p) => lien(p)).join('')}${sortir}</div></details></nav><div id="tip" class="tip" role="status" hidden></div><script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  }

  /* ---------- Chiffres en direct ---------- */
  function direct() {
    const d = ctx.direct(); // { salons: { cle: { discussions, attente } }, confier, ecouter, groupes, causeurs, causerie: { theme: { groupes, membres } } }
    const j = aujourdhui();
    const total = Object.values(d.salons).reduce((n, x) => n + x.discussions, 0);
    const v = {
      enligne: ctx.enLigne(), discussions: total, groupes: d.groupes, causeurs: d.causeurs,
      file: Object.values(d.salons).reduce((n, x) => n + x.attente, 0) + d.confier + d.ecouter,
      confier: d.confier, ecouter: d.ecouter, attente: ctx.rapports.filter((r) => r.statut === 'en attente').length,
      suspendus: lots().length, vis: j.vis, pic: j.pic, disc: j.disc, msg: j.msg, conf: j.conf, cz: j.cz, lc: j.lc, retr: j.retr, parmin: messagesMinute()
    };
    for (const [cle] of ctx.salons) { const x = d.salons[cle] || { discussions: 0, attente: 0 }; v['sd-' + cle] = x.discussions; v['sa-' + cle] = cle === 'ecoute' ? d.confier + d.ecouter : x.attente; }
    for (const cle of Object.keys(ctx.themesCauserie)) { const x = d.causerie[cle] || { groupes: 0, membres: 0 }; v['cg-' + cle] = x.groupes; v['cm-' + cle] = x.membres; }
    const t = trace();
    return Object.assign(Object.fromEntries(Object.entries(v).map(([k, n]) => [k, nb(n)])), { trace: t.d, aire: t.a, tmax: nb(t.max), tdemi: nb(t.max / 2) });
  }
  /** Suspensions en cours, une ligne par décision (une décision pose plusieurs identifiants hachés). */
  function lots() {
    const l = new Map();
    for (const [cle, x] of ctx.sanctions) {
      if (x.fin <= Date.now()) continue;
      const id = x.lot || cle;
      const y = l.get(id);
      if (!y) l.set(id, { id, fin: x.fin, motif: x.motif, debut: x.debut || 0, ip: cle.startsWith('i:') });
      else { y.fin = Math.max(y.fin, x.fin); y.ip = y.ip || cle.startsWith('i:'); }
    }
    return [...l.values()].sort((a, b) => a.fin - b.fin);
  }

  /* ---------- Pages ---------- */
  const jeton = (s) => `<input type="hidden" name="csrf" value="${s.csrf}">`;
  const form = (s, action, champs, bouton, classe = '', confirme = '') => `<form method="post" action="/admin/${action}"${confirme ? ` data-confirme="${e(confirme)}"` : ''}>${jeton(s)}${Object.entries(champs).map(([k, v]) => `<input type="hidden" name="${k}" value="${e(v)}">`).join('')}<button class="${classe}">${bouton}</button></form>`;
  const optionsDuree = Object.entries(DUREES).map(([h, t]) => `<option value="${h}">${t}</option>`).join('');
  const paires = (l) => `<dl class="paires">${l.map(([a, b, cle]) => `<div><dt>${a}</dt><dd${cle ? ` data-d="${cle}"` : ''}>${b}</dd></div>`).join('')}</dl>`;
  const alerteLigne = (texte, lien, nom, bien) => `<div class="al${bien ? ' bien' : ''}">${ico(bien ? 'shield-check' : 'flag')}<p>${texte}</p>${lien ? `<a class="bouton p" href="/admin/${lien}">${nom}</a>` : ''}</div>`;
  const journalHtml = (l) => (l.length ? l.map((x) => `<div class="ligne"><p>${e(x.texte)}</p><small>${dateHeure(x.t)}</small></div>`).join('') : vide('Aucune action pour le moment.'));
  const evolution = (a, b, periode) => { if (!b) return ''; const d = Math.round((a - b) * 100 / b); return `<span class="${d > 0 ? 'hausse' : d < 0 ? 'baisse' : ''}">${d > 0 ? '▲ +' : d < 0 ? '▼ −' : ''}${Math.abs(d)} %</span> ${periode}`; };

  const vues = {
    '': (s) => {
      const d = direct();
      const j = aujourdhui();
      const h = new Date().getUTCHours();
      const hier = jours[cleJour(Date.now() - 86400000)];
      const memeHeure = hier ? Math.round(hier.hd.slice(0, h).reduce((a, b) => a + b, 0) + hier.hd[h] * new Date().getUTCMinutes() / 60) : 0;
      const al = [];
      const vieux = ctx.rapports.filter((r) => r.statut === 'en attente');
      if (reglages.pause) al.push(alerteLigne('<b>Waxtaan est en pause.</b> Aucune nouvelle discussion ne démarre.', 'reglages', 'Reprendre'));
      if (vieux.length) al.push(alerteLigne(`<b>${pluriel(vieux.length, 'signalement')} à traiter.</b> Le plus ancien : ${ilya(Math.min(...vieux.map((r) => r.date)))}.`, 'signalements', 'Décider'));
      if (!ctx.upstashActif) al.push(alerteLigne('<b>Rien n’est sauvegardé.</b> Statistiques et suspensions seront perdues au prochain déploiement.', 'systeme', 'Voir'));
      else if (!distantLu) al.push(alerteLigne('<b>Upstash ne répond pas.</b> Les changements ne sont pas sauvegardés.', 'systeme', 'Voir'));
      if (!process.env.SALT_SECRET) al.push(alerteLigne('<b>SALT_SECRET manque.</b> Les suspensions ne seront pas reconnues après un redémarrage.', 'systeme', 'Voir'));
      if (reglages.fermes.length) al.push(alerteLigne(`<b>${pluriel(reglages.fermes.length, 'salon')} fermé${reglages.fermes.length > 1 ? 's' : ''}</b> : ${reglages.fermes.map((x) => e(nomSalon(x))).join(', ')}.`, 'salons', 'Gérer'));
      if (!al.length) al.push(alerteLigne('Tout va bien. Aucun signalement en attente.', '', '', true));
      const a = annonceActive();
      const cours = ctx.soiree();
      return `<div class="alertes">${al.join('')}</div>
<div class="tuiles">${tuile('En ligne', d.enligne, `Pic du jour : <span data-d="pic">${d.pic}</span>${j.pic ? ' à ' + heure(j.picH) : ''}`, 'enligne')}${tuile('Discussions en cours', d.discussions, `<span data-d="parmin">${d.parmin}</span> messages par minute`, 'discussions')}${tuile('Attendent quelqu’un', d.file, j.attN ? 'Attente moyenne : ' + duree(j.attS / j.attN) : '', 'file')}${tuile('En Causerie', d.causeurs, `dans <span data-d="groupes">${d.groupes}</span> groupe(s)`, 'causeurs')}</div>
${carte('Connectés en direct', mesures.length < 2 ? vide('La courbe commence une minute après le démarrage du serveur. Recharge la page dans un instant.') : `<div class="g"><div class="gy" aria-hidden="true"><span data-d="tmax">${d.tmax}</span><span data-d="tdemi">${d.tdemi}</span><span>0</span></div><div><div class="courbe" role="img" aria-label="Connectés, 3 dernières heures au plus"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path class="a" data-trace="aire" d="${d.aire}"/><path class="l" data-trace="trace" d="${d.trace}"/></svg></div><div class="bornes"><span>${ilya(mesures[0].t)}</span><span>maintenant</span></div></div></div>`, 'une mesure par minute, 3 h au plus')}
<div class="deux">${carte('Aujourd’hui', paires([['Visiteurs uniques (estimation)', d.vis, 'vis'], ['Discussions lancées', d.disc, 'disc'], ['dont 5 messages chacun ou plus', d.lc, 'lc'], ['Messages envoyés', d.msg, 'msg'], ['Durée moyenne', moyenne(j)], ['Entrées en Causerie', d.cz, 'cz'], ['Se sont retrouvés', d.retr, 'retr']]), memeHeure ? evolution(j.disc, memeHeure, 'de discussions par rapport à hier à la même heure') : '')}
${carte('Confessions', paires([['Discussions en cours', d['sd-ecoute'], 'sd-ecoute'], ['Attendent pour se confier', d.confier, 'confier'], ['Attendent pour écouter', d.ecouter, 'ecouter'], ['Mises en relation aujourd’hui', d.conf, 'conf'], ['Soirée confessions', cours ? 'jusqu’à ' + heure(cours.fin) : 'non']]) + `<div class="act">${cours ? form(s, 'soiree', { mode: 'off' }, 'Arrêter la soirée', 'p', 'Arrêter la soirée confessions ?') : form(s, 'soiree', { mode: 'on' }, 'Lancer une soirée de 5 h', 'p', 'Lancer une soirée confessions de 5 heures ?')}</div>`)}</div>
${carte('Affluence d’aujourd’hui', barres(j.heures.map((v, i) => ({ v, court: i + ' h', nom: i + ' h' })), { unite: 'au plus haut', courant: h }), 'connectés au plus haut de chaque heure')}
<div class="deux">${carte('Annonce', a ? `<p class="fort">« ${e(a.texte)} »</p><p>Affichée jusqu’au ${dateHeure(a.fin)}.</p>${form(s, 'annonce-retirer', {}, 'Retirer', 'p')}` : '<p>Aucune annonce sur l’accueil du site.</p><a class="bouton p" href="/admin/reglages">Écrire une annonce</a>')}${carte('Dernières actions', journalHtml(journal.slice(0, 4)))}</div>`;
    },

    signalements: (s, q) => {
      const filtre = ['traites', 'tous'].includes(q.f) ? q.f : 'attente';
      const motif = Object.prototype.hasOwnProperty.call(ctx.motifs, String(q.m)) ? String(q.m) : '';
      const att = (r) => r.statut === 'en attente';
      const dansFiltre = ctx.rapports.filter((r) => (filtre === 'tous' ? true : filtre === 'attente' ? att(r) : !att(r)));
      const parMotif = {};
      for (const r of dansFiltre) parMotif[r.motif] = (parMotif[r.motif] || 0) + 1;
      const liste = dansFiltre.filter((r) => !motif || r.motif === motif).sort((a, b) => att(b) - att(a) || b.date - a.date);
      const nA = ctx.rapports.filter(att).length;
      const url = (f, m) => '/admin/signalements?f=' + f + (m ? '&amp;m=' + encodeURIComponent(m) : '');
      const f = (cle, nom, n) => `<a href="${url(cle, '')}"${filtre === cle ? ' aria-current="true"' : ''}>${nom} <small>${n}</small></a>`;
      const barre = `<div class="filtres">${f('attente', 'À traiter', nA)}${f('traites', 'Traités', ctx.rapports.length - nA)}${f('tous', 'Tous', ctx.rapports.length)}</div>${Object.keys(parMotif).length > 1 ? `<div class="filtres"><a href="${url(filtre, '')}"${motif ? '' : ' aria-current="true"'}>Tous les motifs</a>${Object.entries(parMotif).sort((a, b) => b[1] - a[1]).map(([m, n]) => `<a href="${url(filtre, m)}"${motif === m ? ' aria-current="true"' : ''}>${e(ctx.motifs[m] || m)} <small>${n}</small></a>`).join('')}</div>` : ''}`;
      if (!liste.length) return barre + `<section class="carte">${vide(filtre === 'attente' ? 'Rien à traiter. Tout va bien.' : 'Aucun signalement ici.')}</section>`;
      const montres = liste.slice(0, 60);
      const enLot = montres.some(att) ? `<form id="lot" class="lot" method="post" action="/admin/lot">${jeton(s)}<label><input type="checkbox" id="tout"><span id="nb-lot">Tout sélectionner</span></label><button class="p" name="faire" value="classer">Ne pas suspendre</button><select name="heures" aria-label="Durée">${optionsDuree}</select><button class="p r" name="faire" value="suspendre" data-confirme="Suspendre toutes les personnes sélectionnées ?">Suspendre</button></form>` : '';
      return '<p>Lis les messages avant de décider. Contenu confidentiel, effacé après 48 h ou au redémarrage du serveur.</p>' + barre + enLot + montres.map((r) => {
        const plusieurs = new Set(ctx.rapports.filter((x) => x.cles[0] === r.cles[0]).map((x) => x.rapporteur)).size;
        const envoyes = ctx.rapports.filter((x) => x.clesSignaleur[0] === r.clesSignaleur[0]);
        const sansSuite = envoyes.filter((x) => x.statut === 'classé sans suite').length;
        const messages = r.messages.map((m) => `<div class="m ${m.de === 'signalé' ? 'x' : ''}"><b>${e(m.de)}</b>${e(m.texte)}${m.avant ? `<br><small>modifié, avant : ${m.avant.map(e).join(' → ')}</small>` : ''}</div>`).join('');
        const actions = `<div class="act">${att(r) ? form(s, 'classer', { id: r.id }, 'Ne pas suspendre') : r.statut.startsWith('banni') ? form(s, 'lever', { id: r.id }, 'Lever la suspension') : ''}<form method="post" action="/admin/ban" class="act" style="margin:0">${jeton(s)}<input type="hidden" name="id" value="${r.id}">${att(r) || !r.signaleurSuspendu ? `<select name="heures" aria-label="Durée">${optionsDuree}</select>` : ''}${att(r) ? '<button class="r" name="qui" value="signale">Suspendre le signalé</button>' : ''}${r.signaleurSuspendu ? `<span class="etat rouge">signaleur suspendu ${e(r.signaleurSuspendu)}</span>` : '<button name="qui" value="signaleur" data-confirme="Suspendre la personne qui a signalé ?">Suspendre le signaleur</button>'}</form></div>`;
        return `<section class="carte sig"><div class="ct">${att(r) ? `<input type="checkbox" form="lot" name="ids" value="${r.id}" aria-label="Sélectionner">` : ''}<h2>${e(ctx.motifs[r.motif] || r.motif)}</h2><span class="etat ${att(r) ? 'att' : r.statut.startsWith('banni') ? 'rouge' : ''}">${e(r.statut.replace('banni', 'suspendu').replace('ban levé', 'suspension levée'))}</span></div><p>${ilya(r.date)} · ${e(nomSalon(r.theme))} · personne signalée ${e(r.cible)}</p>${plusieurs > 1 ? `<p><span class="etat rouge">Signalée par ${plusieurs} personnes en 48 h</span></p>` : ''}${sansSuite > 1 || r.rafale ? `<p><span class="etat att">Signaleur à surveiller : ${r.rafale ? 'signale très vite' : sansSuite + ' signalements déjà classés'}</span></p>` : ''}${messages ? `<div class="fil">${messages}</div>` : `<p>${r.theme === 'ecoute' ? 'Confessions : aucun message conservé, seul le motif est connu.' : 'Aucun message échangé.'}</p>`}${actions}</section>`;
      }).join('') + (liste.length > 60 ? `<p>${nb(liste.length - 60)} autres apparaîtront quand ceux-ci seront traités.</p>` : '');
    },

    suspensions: (s, q) => {
      const tous = lots();
      const parMotif = {};
      for (const x of tous) parMotif[x.motif || ''] = (parMotif[x.motif || ''] || 0) + 1;
      const motif = Object.prototype.hasOwnProperty.call(parMotif, String(q.m)) ? String(q.m) : null;
      const l = tous.filter((x) => motif === null || (x.motif || '') === motif);
      const nom = (m) => e(ctx.motifs[m] || 'Motif non enregistré');
      if (!tous.length) return `<section class="carte">${vide('Personne n’est suspendu.')}</section>`;
      return `<p>Seul l’appareil est bloqué, jamais l’adresse IP : les autres personnes du même réseau ne sont pas touchées.</p>
<div class="filtres"><a href="/admin/suspensions"${motif === null ? ' aria-current="true"' : ''}>Toutes <small>${tous.length}</small></a>${Object.entries(parMotif).sort((a, b) => b[1] - a[1]).map(([m, n]) => `<a href="/admin/suspensions?m=${encodeURIComponent(m)}"${motif === m ? ' aria-current="true"' : ''}>${nom(m)} <small>${n}</small></a>`).join('')}</div>
<form id="lot" class="lot" method="post" action="/admin/lever-lots" data-confirme="Lever toutes les suspensions sélectionnées ?">${jeton(s)}<label><input type="checkbox" id="tout"><span id="nb-lot">Tout sélectionner</span></label><button class="p">Lever la sélection</button></form>
<section class="carte">${l.map((x) => `<div class="ligne"><div style="display:flex;gap:12px;align-items:center"><input type="checkbox" form="lot" name="ids" value="${e(x.id)}" aria-label="Sélectionner"><div><b>${nom(x.motif)}</b><p>${definitif(x.fin) ? '<span class="etat rouge">définitive</span>' : `encore ${duree((x.fin - Date.now()) / 1000)}, jusqu’au ${dateHeure(x.fin)}`}${x.debut ? ' · posée ' + ilya(x.debut) : ''}${x.ip ? ' · appareil et IP' : ''}</p></div></div><div class="act" style="margin:0">${definitif(x.fin) ? '' : form(s, 'definitif', { lot: x.id }, 'Rendre définitive', 'p', 'Rendre cette suspension définitive ?')}${form(s, 'lever-lot', { lot: x.id }, 'Lever', 'p')}</div></div>`).join('')}</section>`;
    },

    salons: (s) => {
      const d = direct();
      const j = aujourdhui();
      const bouton = (cle) => (cle === 'libre' ? '<small>ouvert</small>' : form(s, 'salon', { salon: cle }, ferme(cle) ? 'Ouvrir' : 'Fermer', ferme(cle) ? 'p v' : 'p', ferme(cle) ? '' : 'Fermer « ' + nomSalon(cle) + ' » ?'));
      const total = Object.values(j.themes).reduce((a, b) => a + b, 0) || 1;
      const ordre = [...ctx.salons].sort((a, b) => (j.themes[b[0]] || 0) - (j.themes[a[0]] || 0));
      return `<p>Fermer un salon le retire de l’accueil tout de suite. Les discussions en cours continuent, et ceux qui attendaient passent en Discussion libre.</p>
${carte('Discussions à deux', `<div class="defile"><table class="t-salons"><tr><th>Salon</th><th>En cours</th><th>Attente</th><th>Ce jour</th><th>Part</th><th></th></tr>${ordre.map(([cle, nom]) => `<tr><td>${e(nom)}${ferme(cle) ? ' <span class="etat rouge">fermé</span>' : ''}</td><td data-d="sd-${cle}">${d['sd-' + cle]}</td><td data-d="sa-${cle}">${d['sa-' + cle]}</td><td>${nb(j.themes[cle])}</td><td>${pc(j.themes[cle] || 0, total)} %</td><td>${bouton(cle)}</td></tr>`).join('')}</table></div>`, 'du plus au moins utilisé aujourd’hui')}
${carte('Causerie', `<div class="defile"><table><tr><th>Thème</th><th>Groupes</th><th>Personnes</th><th>Entrées</th></tr>${Object.entries(ctx.themesCauserie).map(([cle, nom]) => `<tr><td>${e(nom)}</td><td data-d="cg-${cle}">${d['cg-' + cle]}</td><td data-d="cm-${cle}">${d['cm-' + cle]}</td><td>${nb(j.czt[cle])}</td></tr>`).join('')}</table></div><div class="act">${ferme('causerie') ? '<span class="etat rouge">fermée</span>' : ''}${bouton('causerie')}<a class="bouton p" href="/admin/reglages">Taille des groupes : ${reglages.causerieMax}</a></div>`, 'entrées depuis minuit')}`;
    },

    statistiques: (s, q) => {
      const p = [7, 30, 90].includes(Number(q.p)) ? Number(q.p) : 7;
      const cles = Object.keys(jours).sort();
      const derniers = cles.slice(-p);
      const finis = cles.filter((k) => k !== cleJour()); // aujourd'hui n'est pas fini : on ne compare que des jours complets
      const actuel = finis.slice(-p);
      const avant = finis.slice(0, -p).slice(-p);
      const compare = avant.length === p;
      const somme = (l, n) => l.reduce((t, k) => t + (jours[k][n] || 0), 0);
      const cumul = (n) => { const o = {}; for (const k of derniers) for (const [t, v] of Object.entries(jours[k][n])) o[t] = (o[t] || 0) + v; return o; };
      const record = cles.reduce((m, k) => (jours[k].pic > m.v ? { v: jours[k].pic, k } : m), { v: 0, k: '' });
      const pts = (f) => derniers.map((k) => ({ v: f(jours[k]), court: jourCourt(k), nom: SEMAINE[rangJour(k)] + ' ' + jourCourt(k) }));
      const evo = (n) => (compare ? evolution(somme(actuel, n), somme(avant, n), `par rapport aux ${p} jours d’avant`) : '');
      const moy = (l, a, b) => { const n = somme(l, b); return n ? somme(l, a) / n : 0; };
      const disc = somme(derniers, 'disc');
      const dernier = derniers.length - 1;
      const tempsMin = (v) => (v ? duree(v) : '0');
      return `<div class="filtres">${[7, 30, 90].map((n) => `<a href="/admin/statistiques?p=${n}"${n === p ? ' aria-current="true"' : ''}>${n} jours</a>`).join('')}</div>
${ctx.upstashActif ? '' : `<div class="alertes">${alerteLigne('<b>Ces chiffres seront perdus au prochain déploiement.</b> Ajoute Upstash pour les garder.', 'systeme', 'Voir')}</div>`}
<div class="tuiles">${tuile('Discussions', nb(disc), evo('disc'))}${tuile('Messages', nb(somme(derniers, 'msg')), evo('msg'))}${tuile('Visiteurs par jour', nb(Math.round(somme(actuel.length ? actuel : derniers, 'vis') / (actuel.length || derniers.length))), evo('vis') || 'en moyenne')}${tuile('Record de connectés', nb(record.v), record.v ? 'le ' + jourCourt(record.k) : '')}</div>
<div class="deux">${carte('Visiteurs uniques par jour', barres(pts((j) => j.vis), { unite: 'visiteurs', courant: dernier }), 'estimation')}${carte('Discussions par jour', barres(pts((j) => j.disc), { unite: 'discussions', courant: dernier }))}
${carte('Durée moyenne d’une discussion', barres(pts((j) => (j.dureeN ? j.dureeS / j.dureeN : 0)), { dire: tempsMin, courant: dernier }), 'moyenne : ' + duree(moy(derniers, 'dureeS', 'dureeN')))}${carte('Attente avant de trouver quelqu’un', somme(derniers, 'attN') ? barres(pts((j) => (j.attN ? j.attS / j.attN : 0)), { dire: tempsMin, courant: dernier }) : vide('Compté à partir de cette mise à jour.'), somme(derniers, 'attN') ? 'moyenne : ' + duree(moy(derniers, 'attS', 'attN')) : '')}</div>
${carte('Quand les gens viennent', semaine(derniers), 'connectés au plus haut, heure du Sénégal')}
<div class="deux">${carte('Salons', classement(trier(cumul('themes'), nomSalon).slice(0, 10), 'Rien pour le moment.'), 'discussions, 10 premiers')}${carte('Causerie par thème', classement(trier(cumul('czt'), (t) => ctx.themesCauserie[t] || t), 'Compté à partir de cette mise à jour.'), nb(somme(derniers, 'cz')) + ' entrées')}
${carte('Jeux lancés', classement(trier(cumul('jt'), (t) => JEUX[t] || t), 'Aucun jeu lancé depuis cette mise à jour.'))}${carte('Motifs de signalement', classement(trier(cumul('mo'), (m) => ctx.motifs[m] || m), 'Compté à partir de cette mise à jour.'), nb(somme(derniers, 'sig')) + ' signalements')}</div>
${carte('Qualité des échanges', paires([['Discussions avec 5 messages chacun ou plus', nb(somme(derniers, 'lc')) + (disc ? ' (' + pc(somme(derniers, 'lc'), disc) + ' %)' : '')], ['Messages par discussion, en moyenne', nb(Math.round(somme(derniers, 'msg') / (disc || 1)))], ['Demandes dans « Mes discussions »', nb(somme(derniers, 'ld'))], ['Personnes qui se sont retrouvées', nb(somme(derniers, 'retr')) + ' fois'], ['Signalements pour 100 discussions', (somme(derniers, 'sig') * 100 / (disc || 1)).toFixed(1).replace('.', ',')], ['Suspensions', nb(somme(derniers, 'ban'))], ['Messages masqués par le filtre', nb(somme(derniers, 'filtre'))]]))}
<section class="carte"><details><summary>Voir tous les chiffres, jour par jour</summary><div class="defile"><table><tr><th>Jour</th><th>Visiteurs</th><th>Pic</th><th>Discussions</th><th>Messages</th><th>Durée moy.</th><th>Confessions</th><th>Causerie</th><th>Retrouvailles</th><th>Signalements</th><th>Suspensions</th><th>Msg masqués</th></tr>${[...derniers].reverse().map((k) => { const j = jours[k]; return `<tr><td>${SEMAINE[rangJour(k)]} ${jourCourt(k)}</td><td>${nb(j.vis)}</td><td>${nb(j.pic)}</td><td>${nb(j.disc)}</td><td>${nb(j.msg)}</td><td>${moyenne(j)}</td><td>${nb(j.conf)}</td><td>${nb(j.cz)}</td><td>${nb(j.retr)}</td><td>${nb(j.sig)}</td><td>${nb(j.ban)}</td><td>${nb(j.filtre)}</td></tr>`; }).join('')}</table></div></details><div class="act"><a class="bouton p" href="/admin/statistiques.csv">${ico('download')}Télécharger pour Excel (CSV)</a></div></section>
<p>Les comparaisons portent sur des jours complets, sans aujourd’hui. Uniquement des totaux : aucun message ni identifiant n’est gardé. ${pluriel(cles.length, 'jour')} enregistré${cles.length > 1 ? 's' : ''}, 90 au plus.</p>`;
    },

    suggestions: (s, q) => {
      const c = Object.prototype.hasOwnProperty.call(ctx.categories, String(q.c)) ? String(q.c) : '';
      const n = (k) => ctx.suggestions.filter((x) => x.categorie === k).length;
      const l = ctx.suggestions.filter((x) => !c || x.categorie === c);
      return `<div class="filtres"><a href="/admin/suggestions"${c ? '' : ' aria-current="true"'}>Toutes <small>${ctx.suggestions.length}</small></a>${Object.entries(ctx.categories).filter(([k]) => n(k)).map(([k, nom]) => `<a href="/admin/suggestions?c=${encodeURIComponent(k)}"${c === k ? ' aria-current="true"' : ''}>${e(nom)} <small>${n(k)}</small></a>`).join('')}</div>` + (l.length
        ? `<section class="carte">${l.map((x) => `<div class="ligne haut"><div><span class="etat ${x.categorie === 'probleme' ? 'att' : 'vert'}">${e(ctx.categories[x.categorie] || x.categorie)}</span> <small>${ilya(x.date)}</small><p class="fort" style="white-space:pre-wrap;margin-top:8px;overflow-wrap:anywhere">${e(x.texte)}</p></div>${form(s, 'suggestion-supprimer', { id: x.id }, 'Supprimer', 'p')}</div>`).join('')}</section><p>Gardées au plus 30 jours, et perdues au redémarrage du serveur.</p>`
        : `<section class="carte">${vide('Aucune suggestion pour le moment.')}</section>`);
    },

    reglages: (s) => {
      const a = annonceActive();
      const f = soireeForcee();
      const cours = ctx.soiree();
      const bascule = (titre, texte, cle) => `<div class="ligne"><div><b>${titre}</b>${cle === 'alertes' && !ctx.emailActif ? ' <span class="etat att">non configuré</span>' : ''}<p>${texte}</p></div><form method="post" action="/admin/bascule">${jeton(s)}<input type="hidden" name="cle" value="${cle}"><button class="inter" role="switch" aria-checked="${reglages[cle]}" aria-label="${titre}"></button></form></div>`;
      return `<p>Les changements s’appliquent tout de suite, sans redémarrer le serveur.</p>
<div class="deux">${carte('Annonce sur l’accueil', a ? `<p class="fort">« ${e(a.texte)} »</p><p>Affichée jusqu’au ${dateHeure(a.fin)}.</p>${form(s, 'annonce-retirer', {}, 'Retirer l’annonce')}` : `<form method="post" action="/admin/annonce">${jeton(s)}<label>Texte (160 caractères au plus)<textarea name="texte" maxlength="160" required></textarea></label><label>Durée<select name="heures"><option value="1">1 heure</option><option value="6">6 heures</option><option value="24" selected>24 heures</option><option value="72">3 jours</option></select></label><button class="v">Publier l’annonce</button></form>`)}
${carte('Pause', `<p>${reglages.pause ? 'Waxtaan est en pause. Les discussions en cours continuent, aucune nouvelle ne démarre.' : 'À utiliser avant un déploiement : les discussions en cours se terminent, aucune nouvelle ne démarre.'}</p><form method="post" action="/admin/pause"${reglages.pause ? '' : ' data-confirme="Mettre Waxtaan en pause pour tout le monde ?"'}>${jeton(s)}${reglages.pause ? '<button class="v">Reprendre</button>' : '<label>Message affiché<input name="texte" maxlength="140" placeholder="Petite mise à jour, on revient dans quelques minutes."></label><button class="r">Mettre en pause</button>'}</form>`, reglages.pause ? '<span class="etat att">en pause</span>' : '')}
${carte('Taille des groupes de Causerie', `<p>Waxtaan vise 6 par groupe et ne va au-delà que si tous les groupes du thème sont déjà à 6. Baisser le nombre ne fait sortir personne.</p><form method="post" action="/admin/causerie-max" class="seg">${jeton(s)}${[5, 8, 10].map((n) => `<button name="n" value="${n}"${reglages.causerieMax === n ? ' class="v" aria-pressed="true"' : ''}>${n}</button>`).join('')}</form>`, 'personnes au maximum')}
${carte('Soirée confessions', `<p>Programme habituel : chaque samedi de 20 h à 1 h. En ce moment : <b class="fort">${cours ? 'en cours jusqu’à ' + heure(cours.fin) : 'pas de soirée'}</b>${f ? (f.mode === 'on' ? ' (lancée à la main)' : ' (arrêtée à la main)') : ''}.</p><div class="act">${cours ? form(s, 'soiree', { mode: 'off' }, 'Arrêter la soirée') : form(s, 'soiree', { mode: 'on' }, 'Lancer une soirée de 5 h', 'v')}${f ? form(s, 'soiree', { mode: 'auto' }, 'Revenir au programme') : ''}</div>`)}</div>
${carte('Modération', bascule('Filtre des expressions', '« H ou F », « lo yor », « khour »… : le message est masqué pour l’autre, sans sanction.', 'filtreMots') + bascule('Blocage des contacts', 'Numéros, liens et réseaux sociaux : bloqués jusqu’à 5 messages chacun, et toujours en Causerie et dans Confessions.', 'filtreContacts') + bascule('E-mail pour les signalements graves', ctx.emailActif ? 'Possible mineur, contenu sexuel, harcèlement. Au plus un e-mail toutes les 5 minutes, sans les messages.' : 'Ajoute d’abord RESEND_API_KEY sur Render pour recevoir des e-mails.', 'alertes'))}
${carte('Expressions masquées en plus', `<p>Toute phrase qui contient l’expression sera masquée, avec ou sans accents. Évite les mots courants.</p>${reglages.expressions.map((x, i) => `<div class="ligne"><b>${e(x.texte)}</b>${form(s, 'expression-retirer', { i }, 'Retirer', 'p')}</div>`).join('')}<form method="post" action="/admin/expression" class="act">${jeton(s)}<input name="texte" maxlength="40" required aria-label="Expression à masquer" placeholder="Expression à masquer"><button>Ajouter</button></form>`, reglages.expressions.length ? pluriel(reglages.expressions.length, 'expression') : '')}`;
    },

    systeme: (s) => {
      const m = process.memoryUsage();
      const etat = (ok, bien, mal) => `<span class="etat ${ok ? 'vert' : 'att'}">${ok ? bien : mal}</span>`;
      const l = (nom, valeur, note) => `<div class="ligne"><div><b>${nom}</b>${note ? `<p>${note}</p>` : ''}</div>${valeur}</div>`;
      const refusees = ctx.originesRefusees();
      const actives = [...sessions.values()].filter((x) => x.fin > Date.now()).sort((a, b) => b.debut - a.debut);
      const mo = Math.round(m.rss / 1048576);
      return `<div class="tuiles">${tuile('En marche depuis', duree((Date.now() - demarrage) / 1000))}${tuile('Mémoire', mo + ' Mo', 'sur 512 Mo chez Render (' + pc(mo, 512) + ' %)')}${tuile('Processeur', charge.cpu + ' %', 'd’un cœur, dernière minute')}${tuile('Version en ligne', e(String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'locale'), nb(ctx.sessions()) + ' session(s) en mémoire')}</div>
${carte('Qui a accès à cette page', `${actives.map((x) => l(e(x.nav) + (x === s ? ' <span class="etat vert">toi, ici</span>' : ''), `<small>ouverte ${ilya(x.debut)}</small>`)).join('')}${actives.length > 1 ? `<div class="act">${form(s, 'fermer-sessions', {}, 'Déconnecter les autres', 'r', 'Déconnecter tous les autres appareils ?')}</div>` : ''}<p style="margin:14px 0 0">Tu vois un appareil que tu ne connais pas ? Déconnecte les autres, puis change ADMIN_KEY sur Render : l’ancienne clé ne marchera plus.</p>`, pluriel(actives.length, 'appareil') + ' connecté' + (actives.length > 1 ? 's' : ''))}
${carte('Dernières connexions à l’admin', connexions.length ? connexions.slice(0, 12).map((x) => `<div class="ligne"><p>${e(x.nav)}</p><small>${dateHeure(x.t)}</small></div>`).join('') : vide('Aucune connexion enregistrée pour le moment.'), echecs.n ? `${pluriel(echecs.n, 'essai')} raté${echecs.n > 1 ? 's' : ''}, le dernier ${ilya(echecs.t)}` : 'aucun essai raté')}
${carte('Configuration', l('Sauvegarde Upstash', etat(ctx.upstashActif && distantLu, 'active', ctx.upstashActif ? 'injoignable' : 'absente'), 'Garde les statistiques, les réglages, les suspensions et « Mes discussions » après un déploiement. Variables : UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN.') + l('SALT_SECRET', etat(Boolean(process.env.SALT_SECRET), 'présent', 'absent'), 'Sans lui, les suspensions ne sont pas reconnues après un redémarrage.') + l('E-mails (Resend)', etat(ctx.emailActif, 'actifs', 'absents'), 'Suggestions et signalements graves par e-mail. Variable : RESEND_API_KEY.') + l('Suspension par adresse IP', `<span class="etat">${ctx.banIp ? 'active' : 'désactivée'}</span>`, 'Désactivée exprès : une adresse est souvent partagée par plusieurs personnes.'))}
${refusees.length ? carte('Sites refusés', `<p>Ces adresses ont essayé de se connecter au serveur. Si l’une est à toi, ajoute-la à CLIENT_ORIGIN sur Render.</p>${refusees.slice(0, 10).map((o) => `<div class="ligne"><p style="overflow-wrap:anywhere">${e(o)}</p></div>`).join('')}`) : ''}
${carte('Journal des actions', journalHtml(journal), 'les 60 dernières')}`;
    }
  };
  const JEUX = { quiz: 'Quiz', devinette: 'Devinettes', prefere: 'Tu préfères', mot: 'Mot mystère' };
  const nomSalon = (cle) => (cle === 'causerie' ? 'Causerie' : (ctx.salons.find((x) => x[0] === cle) || [0, cle])[1]);

  /* ---------- Actions ---------- */
  const rapport = (b) => ctx.rapports.find((r) => String(r.id) === String(b.id));
  const choisis = (b) => [].concat(b.ids || []).slice(0, 500).map(String);
  /** Suspend la personne signalée ; ses autres signalements en attente sont réglés en même temps. */
  function suspendre(r, h) {
    for (const x of ctx.rapports) if (x.statut === 'en attente' && x.cles[0] === r.cles[0]) x.statut = 'banni ' + DUREES[h];
    ctx.bannir(h > 2 ? r.cles.filter((c) => !c.startsWith('i:')) : r.cles, r.motif, h * 3600 * 1000);
    noter('ban');
  }
  function leverLot(lot) {
    const cles = [...ctx.sanctions].filter(([cle, x]) => (x.lot || cle) === lot).map(([cle]) => cle);
    if (!cles.length) return false;
    ctx.leverBan(cles);
    for (const r of ctx.rapports) {
      if (r.statut.startsWith('banni') && r.cles.some((c) => cles.includes(c))) r.statut = 'ban levé';
      if (r.signaleurSuspendu && cles.includes(r.clesSignaleur[0])) r.signaleurSuspendu = '';
    }
    return true;
  }
  const actions = {
    /** Plusieurs signalements d'un coup : classer, ou suspendre pour la même durée. */
    lot(b) {
      const h = DUREES[b.heures] ? Number(b.heures) : 2;
      let n = 0;
      for (const id of choisis(b)) {
        const r = rapport({ id });
        if (!r || r.statut !== 'en attente') continue; // déjà réglé, par exemple avec un autre signalement de la même personne
        if (b.faire === 'suspendre') suspendre(r, h);
        else if (b.faire === 'classer') r.statut = 'classé sans suite';
        else continue;
        n += 1;
      }
      if (n) noterAction(b.faire === 'suspendre' ? n + ' suspension(s) de ' + DUREES[h] + ', en lot' : n + ' signalement(s) classé(s) sans suite, en lot');
      return 'signalements';
    },
    'lever-lots'(b) {
      const n = choisis(b).filter(leverLot).length;
      if (n) noterAction(n + ' suspension(s) levée(s), en lot');
      return 'suspensions';
    },
    'fermer-sessions'(b, s) {
      let n = 0;
      for (const [k, x] of sessions) if (x !== s) { sessions.delete(k); n += 1; }
      if (n) noterAction(n + ' autre(s) appareil(s) déconnecté(s) de l’admin');
      return 'systeme';
    },
    ban(b) {
      const r = rapport(b);
      const h = DUREES[b.heures] ? Number(b.heures) : 2;
      if (r && b.qui === 'signaleur') { // le signalement lui-même reste à trancher
        if (r.signaleurSuspendu) return 'signalements';
        for (const x of ctx.rapports) if (x.clesSignaleur[0] === r.clesSignaleur[0]) x.signaleurSuspendu = DUREES[h];
        ctx.bannir(r.clesSignaleur, 'comportement', h * 3600 * 1000);
        noter('ban');
        noterAction('Signaleur suspendu ' + DUREES[h]);
        return 'signalements';
      }
      if (!r || r.statut !== 'en attente') return 'signalements';
      suspendre(r, h);
      noterAction((h === DEFINITIF_H ? 'Suspension définitive' : 'Suspension de ' + DUREES[h]) + ' : ' + (ctx.motifs[r.motif] || r.motif));
      return 'signalements';
    },
    classer(b) {
      const r = rapport(b);
      if (r && r.statut === 'en attente') { r.statut = 'classé sans suite'; noterAction('Signalement classé sans suite : ' + (ctx.motifs[r.motif] || r.motif)); }
      return 'signalements';
    },
    lever(b) {
      const r = rapport(b);
      if (!r || !r.statut.startsWith('banni')) return 'signalements';
      const memes = ctx.rapports.filter((x) => x.statut.startsWith('banni') && x.cles[0] === r.cles[0]);
      ctx.leverBan(memes.flatMap((x) => x.cles));
      for (const x of memes) x.statut = 'ban levé';
      noterAction('Suspension levée');
      return 'signalements';
    },
    'lever-lot'(b) { if (leverLot(String(b.lot))) noterAction('Suspension levée'); return 'suspensions'; },
    definitif(b) {
      const l = [...ctx.sanctions].filter(([cle, x]) => (x.lot || cle) === b.lot);
      if (l.length && !definitif(l[0][1].fin)) {
        const cles = l.map(([cle]) => cle);
        ctx.bannir(cles, l[0][1].motif, DEFINITIF_H * 3600 * 1000);
        for (const r of ctx.rapports) {
          if (r.statut.startsWith('banni') && r.cles.some((c) => cles.includes(c))) r.statut = 'banni ' + DUREES[DEFINITIF_H];
          if (r.signaleurSuspendu && cles.includes(r.clesSignaleur[0])) r.signaleurSuspendu = DUREES[DEFINITIF_H];
        }
        noterAction('Suspension rendue définitive');
      }
      return 'suspensions';
    },
    salon(b) {
      const cle = String(b.salon);
      if (cle === 'libre' || !(cle === 'causerie' || ctx.salons.some((x) => x[0] === cle))) return 'salons';
      const ouvre = ferme(cle);
      reglages.fermes = ouvre ? reglages.fermes.filter((x) => x !== cle) : [...reglages.fermes, cle];
      if (!ouvre) ctx.salonFerme(cle);
      noterAction((ouvre ? 'Salon ouvert : ' : 'Salon fermé : ') + nomSalon(cle));
      return 'salons';
    },
    pause(b) {
      reglages.pause = !reglages.pause;
      reglages.pauseTexte = reglages.pause ? propre(b.texte, 140) || 'Petite mise à jour, on revient dans quelques minutes.' : '';
      noterAction(reglages.pause ? 'Waxtaan mis en pause' : 'Fin de la pause');
      if (!reglages.pause) ctx.relancerFiles();
      return 'reglages';
    },
    annonce(b) {
      const texte = propre(b.texte, 160);
      const h = Math.min(72, Math.max(1, Number(b.heures) || 24));
      if (texte) { reglages.annonce = { id: crypto.randomBytes(6).toString('hex'), texte, fin: Date.now() + h * 3600 * 1000 }; noterAction('Annonce publiée : ' + texte); }
      return 'reglages';
    },
    'annonce-retirer'() { reglages.annonce = null; noterAction('Annonce retirée'); return 'reglages'; },
    soiree(b) {
      if (b.mode === 'on') reglages.soiree = { mode: 'on', fin: Date.now() + 5 * 3600 * 1000 };
      else if (b.mode === 'off') { const x = ctx.soiree(); reglages.soiree = x && !(reglages.soiree && reglages.soiree.mode === 'on' && !ctx.soireeProgrammee()) ? { mode: 'off', fin: (ctx.soireeProgrammee() || x).fin } : null; }
      else reglages.soiree = null;
      ctx.diffuserSoiree();
      noterAction({ on: 'Soirée confessions lancée', off: 'Soirée confessions arrêtée' }[b.mode] || 'Soirée : retour au programme');
      return 'reglages';
    },
    'causerie-max'(b) {
      const n = Number(b.n);
      if ([5, 8, 10].includes(n) && n !== reglages.causerieMax) { reglages.causerieMax = n; noterAction('Causerie : ' + n + ' personnes au maximum par groupe'); }
      return 'reglages';
    },
    bascule(b) {
      const noms = { filtreMots: 'Filtre des expressions', filtreContacts: 'Blocage des contacts', alertes: 'E-mail des signalements graves' };
      if (Object.prototype.hasOwnProperty.call(noms, b.cle)) { reglages[b.cle] = !reglages[b.cle]; noterAction(noms[b.cle] + (reglages[b.cle] ? ' activé' : ' désactivé')); }
      return 'reglages';
    },
    expression(b) {
      const texte = propre(b.texte, 40);
      const simple = ctx.normaliser(texte);
      if (simple.length >= 3 && reglages.expressions.length < 60 && !reglages.expressions.some((x) => x.simple === simple)) {
        reglages.expressions.push({ texte, simple });
        noterAction('Expression masquée ajoutée : ' + texte);
      }
      return 'reglages';
    },
    'expression-retirer'(b) {
      const x = reglages.expressions[Number(b.i)];
      if (x) { reglages.expressions.splice(Number(b.i), 1); noterAction('Expression retirée : ' + x.texte); }
      return 'reglages';
    },
    'suggestion-supprimer'(b) {
      const i = ctx.suggestions.findIndex((x) => String(x.id) === String(b.id));
      if (i >= 0) ctx.suggestions.splice(i, 1);
      return 'suggestions';
    }
  };
  const propre = (t, max) => String(t || '').replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

  /* ---------- Adresses ---------- */
  function installer(app) {
    app.use('/admin', express.urlencoded({ extended: false, limit: '16kb' }));
    app.post('/admin/connexion', (req, res) => {
      entetes(res);
      if (!ctx.autorise(req, req.body && req.body.key)) return res.status(401).type('html').send(mauvaiseCle());
      ouvrirSession(req, res);
      res.redirect(303, '/admin');
    });
    app.get('/admin/direct', (req, res) => { entetes(res); if (!session(req)) return res.status(401).json({}); res.json(direct()); });
    app.get('/admin/statistiques.csv', (req, res) => {
      entetes(res);
      if (!session(req)) return res.redirect(303, '/admin');
      const col = ['vis', 'pic', 'disc', 'lc', 'msg', 'conf', 'cz', 'retr', 'sig', 'ban', 'sugg', 'filtre'];
      const lignes = Object.keys(jours).sort().map((k) => [k, ...col.map((c) => jours[k][c]), jours[k].dureeN ? Math.round(jours[k].dureeS / jours[k].dureeN) : '', jours[k].attN ? Math.round(jours[k].attS / jours[k].attN) : ''].join(';'));
      res.setHeader('Content-Disposition', 'attachment; filename="waxtaan-statistiques.csv"');
      res.type('text/csv').send('\ufeffJour;Visiteurs;Pic;Discussions;Dont 5 messages chacun;Messages;Confessions;Causerie;Retrouvailles;Signalements;Suspensions;Suggestions;Messages masqués;Durée moyenne (s);Attente moyenne (s)\r\n' + lignes.join('\r\n') + '\r\n');
    });
    app.get(['/admin', '/admin/:page'], (req, res) => {
      const id = req.params.page || '';
      const nonce = crypto.randomBytes(12).toString('base64');
      entetes(res, nonce);
      // Ancien lien /admin?key=… : on ouvre la session puis on retire la clé de l'adresse.
      if (typeof req.query.key === 'string') {
        if (!ctx.autorise(req, req.query.key)) return res.status(401).type('html').send(mauvaiseCle());
        ouvrirSession(req, res);
        return res.redirect(303, '/admin');
      }
      const s = session(req);
      if (!s) return res.status(401).type('html').send(pageConnexion(''));
      const page = PAGES.find((p) => p[0] === id);
      if (!page) return res.redirect(303, '/admin');
      releverPic();
      res.type('html').send(gabarit(id, page[1], vues[id](s, req.query), s, nonce));
    });
    app.post('/admin/:action', (req, res) => {
      entetes(res);
      const s = session(req);
      const b = req.body || {};
      if (!s || b.csrf !== s.csrf) return res.status(401).type('html').send(pageConnexion('Ta session a expiré. Reconnecte-toi.'));
      if (req.params.action === 'deconnexion') { for (const [k, x] of sessions) if (x === s) sessions.delete(k); cookie(req, res, '', 0); return res.redirect(303, '/admin'); }
      const agir = Object.prototype.hasOwnProperty.call(actions, req.params.action) && actions[req.params.action];
      if (!agir) return res.redirect(303, '/admin');
      const retour = agir(b, s);
      diffuser();
      res.redirect(303, '/admin/' + retour);
    });
  }

  return { installer, demarrer, enregistrer: () => { modifie = true; return enregistrer(); }, noter, noterDans, noterAttente, noterTheme, noterDuree, noterVisiteur, reglages, etatPublic, ferme, soireeForcee, expressionAjoutee, alerter };
};
