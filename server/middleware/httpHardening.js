// HTTP-level hardening shared by the Express entrypoint. Kept in a small module
// so both guards can be unit-tested without booting the full app or Mongo.

// Methods this JSON API never serves: TRACE/TRACK (XST/proxy fingerprinting),
// CONNECT (tunnelling), and WebDAV verbs used by scanners. Refuse them before
// body parsing or route handling so they cost one middleware hop.
const UNSUPPORTED_HTTP_METHODS = Object.freeze([
    'TRACE',
    'TRACK',
    'CONNECT',
    'PROPFIND',
    'PROPPATCH',
    'MKCOL',
    'COPY',
    'MOVE',
    'LOCK',
    'UNLOCK',
]);
const UNSUPPORTED_METHOD_SET = new Set(UNSUPPORTED_HTTP_METHODS);
const ALLOWED_METHODS_HEADER = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';

// Mirrors the edge configs (app/Caddyfile, app/netlify.toml, app/vercel.json,
// app/vite.config.js) so backend-served responses carry the same browser
// feature allowlist. Camera/microphone/payment stay self-scoped because the
// storefront uses them; unused powerful features are disabled for the origin.
const API_PERMISSIONS_POLICY = 'camera=(self), microphone=(self), geolocation=(), payment=(self), usb=(), serial=(), bluetooth=()';

const blockUnsupportedHttpMethods = (req, res, next) => {
    const method = String(req.method || '').toUpperCase();
    if (!UNSUPPORTED_METHOD_SET.has(method)) return next();

    const requestId = req.requestId || req.headers?.['x-request-id'] || '';
    res.set('Cache-Control', 'no-store');
    res.set('Allow', ALLOWED_METHODS_HEADER);
    return res.status(405).json({
        status: 'error',
        message: 'Method not allowed',
        requestId,
    });
};

const applyApiPermissionsPolicy = (_req, res, next) => {
    res.setHeader('Permissions-Policy', API_PERMISSIONS_POLICY);
    next();
};

module.exports = {
    ALLOWED_METHODS_HEADER,
    API_PERMISSIONS_POLICY,
    UNSUPPORTED_HTTP_METHODS,
    applyApiPermissionsPolicy,
    blockUnsupportedHttpMethods,
};
