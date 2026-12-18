/**
 * Intrusion shield: high-confidence exploit probe detection.
 *
 * The abuse shield already scores coarse behavioural signals (scanner user
 * agents, oversized paths, honeypot form fields), but those signals only
 * reach the blocking threshold for the noisiest probes. This module scans the
 * raw request line, selected headers, and the (already sanitized) body for
 * exploit syntax that legitimate marketplace traffic never carries:
 * traversal, SQL/NoSQL injection, XSS, command injection, JNDI lookups, XXE,
 * obvious SSRF targets, template injection, and classic scanner-file probes.
 *
 * Everything here is synchronous and bounded so it can run on every request
 * ahead of the route handlers. Any single match is treated as a block-worthy
 * intrusion probe; repeated probes escalate to a temporary IP denylist in
 * abuseShield.
 */

const { HONEYPOT_PATHS } = require('./invisibleFabric/config');

const MAX_URL_SCAN_CHARS = 4096;
const MAX_HEADER_SCAN_CHARS = 1024;
const MAX_BODY_SCAN_CHARS = 16384;
const MAX_BODY_DEPTH = 8;

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
const HONEYPOT_PATH_SET = new Set(HONEYPOT_PATHS);

const parseBoolean = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return fallback;
};

const parseBoundedInt = (value, fallback, { min = 1, max = 86400 } = {}) => {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
};

const getIntrusionShieldConfig = (env = process.env) => {
    const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
    // On by default outside Jest. Tests run with NODE_ENV=test and many suites
    // intentionally send exploit-shaped fixtures through the full app; leaving
    // the shield off there prevents those fixtures from poisoning the shared
    // 127.0.0.1 identity. Explicit INTRUSION_SHIELD_ENABLED=true enables it in
    // tests that exercise the shield itself.
    const enabled = parseBoolean(env.INTRUSION_SHIELD_ENABLED, nodeEnv !== 'test');
    return Object.freeze({
        enabled,
        strikeThreshold: parseBoundedInt(env.INTRUSION_SHIELD_STRIKE_THRESHOLD, 2, { min: 1, max: 20 }),
        strikeWindowSeconds: parseBoundedInt(env.INTRUSION_SHIELD_STRIKE_WINDOW_SECONDS, 600, { min: 30, max: 86400 }),
        denyTtlSeconds: parseBoundedInt(env.INTRUSION_SHIELD_DENY_TTL_SECONDS, 1800, { min: 60, max: 86400 }),
    });
};

const ATTACK_SIGNATURES = Object.freeze([
    {
        category: 'path_traversal',
        pattern: /(?:\.\.[/\\]|\/etc\/(?:passwd|shadow|hosts)\b|\/proc\/self\/environ\b|\b(?:win\.ini|boot\.ini)\b|\/\.aws\/credentials\b|\/\.ssh\/(?:id_rsa|id_ed25519)\b|\.\.%2f|%2e%2e%2f)/i,
    },
    {
        category: 'sql_injection',
        pattern: /\bunion\s+(?:all\s+)?select\b|\binformation_schema\b|\bload_file\s*\(|\binto\s+outfile\b|\bwaitfor\s+delay\b|\bxp_cmdshell\b|\b(?:sleep|benchmark|pg_sleep|extractvalue|updatexml)\s*\(|(?:['"]|\)|\s)(?:or|and)\s+(?:'[^']{1,40}'\s*=\s*'[^']{1,40}'|\d{1,6}\s*=\s*\d{1,6})|['"]\s*(?:--|#|\/\*)/i,
    },
    {
        category: 'nosql_injection',
        pattern: /\$(?:where|ne|gt|gte|lt|lte|regex|exists|in|nin|elemMatch|function|or|and|not)\b/i,
    },
    {
        category: 'cross_site_scripting',
        pattern: /<\s*\/?\s*(?:script|iframe|object|embed|math)\b|<\s*(?:img|svg|body|details|input|video|audio|source)\b[^>]{0,200}\bon[a-z]{3,20}\s*=|\bon(?:error|load|click|dblclick|mouseover|mouseenter|mouseleave|mousedown|mouseup|focus|blur|submit|reset|change|input|keydown|keyup|keypress|animationstart|animationend|toggle|pointerover|pointerdown)\s*=\s*(?:['"]|[a-z_$])|\bjavascript\s*:\s*[^\s'"]|\bdata:text\/html/i,
    },
    {
        category: 'command_injection',
        pattern: /(?:;|\||&&|\|\|)\s*(?:cat|ls|id|whoami|uname|curl|wget|nc|netcat|bash|sh|powershell|cmd|ping|nslookup)\b|\b(?:cmd(?:\.exe)?|powershell(?:\.exe)?)\s+\/c\b|\$\(\s*(?:cat|ls|id|whoami|uname|curl|wget|nc|bash|sh)\b/i,
    },
    {
        category: 'jndi_lookup',
        pattern: /\$\{jndi:(?:ldap|rmi|dns|http|https|iiop|corba|nds|nis):/i,
    },
    {
        category: 'xml_external_entity',
        pattern: /<!DOCTYPE[^>]{0,200}\[|<!ENTITY\s+[A-Za-z%]/i,
    },
    {
        category: 'server_side_request_forgery',
        pattern: /169\.254\.169\.254|metadata\.google\.internal|metadata\.azure\.com|100\.100\.100\.200|(?:gopher|file|dict):\/\//i,
    },
    {
        category: 'template_injection',
        pattern: /\{\{\s*(?:7\*7|config|self|request|constructor|__class__|__mro__)|\$\{\s*7\*7\s*\}|<%=?\s*(?:7\*7|system\s*\(|exec\s*\()/i,
    },
]);

const MALICIOUS_PATH_PATTERN = /\/\.git(?:\/|$)|\.git\/(?:config|HEAD)\b|\/\.env(?:\b|\/|\?|$)|\/\.aws\/credentials\b|\/\.ssh\/|\/wp-login\.php\b|\/xmlrpc\.php\b|\/vendor\/phpunit\b|\/cgi-bin\/|\/actuator(?:\/|\b)|\/phpinfo\.php\b|\/config\.(?:json|php|ya?ml)\b|\/backup\.(?:zip|sql|tar|gz)\b|\/\.DS_Store\b/i;

const SCANNER_TOOL_UA_PATTERN = /\b(?:sqlmap|nikto|nmap|masscan|acunetix|nessus|openvas|wpscan|dirbuster|gobuster|ffuf|hydra|havij|zgrab|nuclei|commix|w3af|netsparker|arachni|whatweb|jaeles|skipfish)\b/i;

const decodePercentEscapes = (value = '') => {
    const raw = String(value || '');
    if (!raw) return '';
    const decodeOnce = (text) => {
        try {
            return decodeURIComponent(text);
        } catch {
            // One stray `%` must not hide the rest of the payload from the
            // scanner, so decode each valid escape individually.
            return text.replace(/%[0-9a-f]{2}/gi, (match) => {
                try {
                    return decodeURIComponent(match);
                } catch {
                    return match;
                }
            });
        }
    };
    // Two passes catch the common double-encoded `%252e%252e%252f` shape.
    let current = decodeOnce(raw);
    const second = decodeOnce(current);
    if (second !== current) current = second;
    return current;
};

const appendBodyStrings = (value, state, depth = 0, seen = new Set()) => {
    if (state.remaining <= 0 || depth > MAX_BODY_DEPTH || value === null || value === undefined) return;
    if (typeof value === 'string') {
        const slice = value.slice(0, state.remaining);
        state.parts.push(slice);
        state.remaining -= slice.length;
        return;
    }
    if (typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
        for (const item of value) appendBodyStrings(item, state, depth + 1, seen);
        return;
    }
    for (const [key, entry] of Object.entries(value)) {
        appendBodyStrings(key, state, depth + 1, seen);
        appendBodyStrings(entry, state, depth + 1, seen);
    }
};

const normalizePathname = (req = {}) => {
    const raw = String(req.path || req.originalUrl || req.url || '/').split('?')[0];
    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        // Keep the raw path when percent-encoding is malformed.
    }
    const trimmed = decoded.replace(/\/+$/, '');
    return (trimmed || '/').toLowerCase();
};

const buildScanText = (req = {}) => {
    const targets = [];
    const rawUrl = String(req.originalUrl || req.url || req.path || '').slice(0, MAX_URL_SCAN_CHARS);
    if (rawUrl) {
        targets.push(decodePercentEscapes(rawUrl).replace(/\+/g, ' '));
    }

    const headers = req.headers || {};
    const headerNames = ['user-agent', 'referer', 'x-forwarded-for', 'x-real-ip', 'x-request-id', 'x-aura-device-id'];
    for (const name of headerNames) {
        const value = headers[name];
        if (value === undefined || value === null) continue;
        const text = Array.isArray(value) ? value.join(', ') : String(value);
        if (!text) continue;
        targets.push(decodePercentEscapes(text).slice(0, MAX_HEADER_SCAN_CHARS));
    }

    if (req.body && typeof req.body === 'object') {
        const state = { parts: [], remaining: MAX_BODY_SCAN_CHARS };
        appendBodyStrings(req.body, state);
        if (state.parts.length) {
            targets.push(decodePercentEscapes(state.parts.join('\n')));
        }
    }

    return targets.join('\n');
};

/**
 * Scans a request for high-confidence exploit syntax.
 * @returns {{ matched: boolean, categories: string[] }}
 */
const scanRequestForAttackSignatures = (req = {}) => {
    const categories = [];
    const pathname = normalizePathname(req);
    const scanText = buildScanText(req);

    for (const signature of ATTACK_SIGNATURES) {
        if (signature.pattern.test(scanText)) {
            categories.push(signature.category);
        }
    }

    if (!HONEYPOT_PATH_SET.has(pathname) && MALICIOUS_PATH_PATTERN.test(pathname)) {
        categories.push('malicious_path_probe');
    }

    const userAgent = String(req.headers?.['user-agent'] || '');
    if (userAgent && SCANNER_TOOL_UA_PATTERN.test(userAgent)) {
        categories.push('scanner_tool_user_agent');
    }

    const unique = [...new Set(categories)];
    return {
        matched: unique.length > 0,
        categories: unique,
    };
};

module.exports = {
    ATTACK_SIGNATURES,
    decodePercentEscapes,
    getIntrusionShieldConfig,
    scanRequestForAttackSignatures,
};
