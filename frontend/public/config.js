/**
 * Adresse du serveur Socket.io (hébergé sur Render).
 * ➜ En production, remplace URL_PRODUCTION par l'adresse EXACTE que Render te donne
 *   (ex. https://waxtaan-server.onrender.com).
 *   Écris-la complète, avec https://, sans slash final : le code corrige les petites
 *   erreurs (espaces, slash final, "wss://https://…"), mais pas une mauvaise adresse.
 * ➜ En local (localhost / 127.0.0.1), la page se connecte automatiquement à
 *   http://localhost:3000.
 */
(function () {
  var URL_PRODUCTION = 'https://waxtaan-server.onrender.com';
  var URL_LOCAL = 'http://localhost:3000';

  function normaliser(brut) {
    var u = String(brut || '').trim().replace(/^["']+|["']+$/g, '').trim();
    u = u.replace(/^(wss?:\/\/)+(?=https?:\/\/)/i, '');   // wss://https://x → https://x
    u = u.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
    if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u; // schéma oublié
    return u.replace(/\/+$/, '');                           // pas de slash final
  }

  var h = window.location.hostname;
  var enLocal = h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  window.WAXTAAN_SERVER_URL = normaliser(enLocal ? URL_LOCAL : URL_PRODUCTION);
})();
