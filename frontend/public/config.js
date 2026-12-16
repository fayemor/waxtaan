/**
 * Adresse du serveur Socket.io (hébergé sur Render).
 * ➜ Remplace l'URL de production par celle que Render te donne
 *   (ex. https://waxtaan-server.onrender.com), SANS slash final.
 */
(function () {
  var h = window.location.hostname;
  var enLocal = h === 'localhost' || h === '127.0.0.1';
  window.WAXTAAN_SERVER_URL = enLocal
    ? 'http://localhost:3000'
    : 'https://waxtaan-server.onrender.com';
})();
