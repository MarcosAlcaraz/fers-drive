/* global window, location, parent */
// Documento de Turnstile: en un origen dedicado (FD_TURNSTILE_ORIGIN, change 15) o, en el modo de
// compatibilidad, en el propio origen de la app; CSP propia que solo admite Cloudflare y
// `frame-ancestors` limitado al origen de la app. Solo envía el token a la página que lo incrusta,
// al origen que esta declara en el fragmento, y solo si ese origen es de verdad su ancestro.
(function () {
  var params = new URLSearchParams(location.hash.slice(1));
  var origin = params.get('origin') || '';
  function validOrigin(value) {
    try {
      return new URL(value).origin === value;
    } catch {
      return false;
    }
  }
  function ancestorMatches() {
    // Chromium y WebKit exponen el origen real del documento que nos enmarca.
    var ancestors = location.ancestorOrigins;
    if (!ancestors) return true;
    return ancestors.length > 0 && ancestors[0] === origin;
  }
  // Acción del flujo (login, register…): Turnstile la firma en el token y el servidor la exige.
  var action = params.get('action') || '';
  var allowed =
    parent !== window && validOrigin(origin) && ancestorMatches() && /^[a-z_-]{1,32}$/.test(action);
  function send(token) {
    if (allowed) parent.postMessage({ type: 'fd-turnstile', token: token }, origin);
  }
  window.fdTurnstileReady = function () {
    if (!allowed) return;
    window.turnstile.render('#widget', {
      sitekey: params.get('sitekey'),
      action: action,
      language: params.get('lang') || 'auto',
      callback: function (token) {
        send(token);
      },
      'expired-callback': function () {
        send(null);
      },
      'error-callback': function () {
        send(null);
      },
    });
  };
})();
