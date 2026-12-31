// Shared lockfile parsing for npm (package-lock.json) and Bun (bun.lock).
//
// Bun text lockfiles are JSONC: comments and trailing commas are valid. The
// gates must read the same bytes Bun writes, so parsing strips comments and
// trailing commas while preserving string contents.

/**
 * Strip JSONC comments and trailing commas without touching string literals.
 * @param {string} text
 * @returns {string}
 */
export const stripJsonc = (text) => {
    let withoutComments = '';
    let index = 0;
    let inString = false;
    let escaped = false;

    while (index < text.length) {
        const char = text[index];
        if (inString) {
            withoutComments += char;
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            index += 1;
            continue;
        }
        if (char === '"') {
            inString = true;
            withoutComments += char;
            index += 1;
            continue;
        }
        if (char === '/' && text[index + 1] === '/') {
            while (index < text.length && text[index] !== '\n') index += 1;
            continue;
        }
        if (char === '/' && text[index + 1] === '*') {
            index += 2;
            while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
                if (text[index] === '\n') withoutComments += '\n';
                index += 1;
            }
            index = Math.min(text.length, index + 2);
            continue;
        }
        withoutComments += char;
        index += 1;
    }

    let result = '';
    inString = false;
    escaped = false;
    for (let cursor = 0; cursor < withoutComments.length; cursor += 1) {
        const char = withoutComments[cursor];
        if (inString) {
            result += char;
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') inString = false;
            continue;
        }
        if (char === '"') {
            inString = true;
            result += char;
            continue;
        }
        if (char === ',') {
            let lookahead = cursor + 1;
            while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead])) {
                lookahead += 1;
            }
            if (withoutComments[lookahead] === '}' || withoutComments[lookahead] === ']') {
                continue;
            }
        }
        result += char;
    }
    return result;
};

/**
 * @param {string} text
 * @param {string} [label]
 */
export const parseLockfileText = (text, label = 'lockfile') => {
    try {
        return JSON.parse(stripJsonc(text));
    } catch (error) {
        throw new Error(`${label}: invalid JSON/JSONC (${error.message})`);
    }
};

/**
 * Bun text lockfiles have array entries in `packages`; npm lockfiles have
 * object entries keyed by node_modules path.
 * @param {unknown} lock
 */
export const isBunLockfile = (lock) => {
    if (!lock || typeof lock !== 'object' || !lock.packages || typeof lock.packages !== 'object') {
        return false;
    }
    const values = Object.values(lock.packages);
    if (values.length > 0) return Array.isArray(values[0]);
    return Boolean(lock.workspaces && typeof lock.workspaces === 'object' && !Array.isArray(lock.workspaces));
};

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+].*)?$/;

export const isRegistryVersion = (value) => VERSION_PATTERN.test(String(value || ''));

/**
 * Parse a Bun package id such as `@scope/name@1.2.3`, `name@file:vendor/x`,
 * or an alias id. Returns the resolved package name and version spec.
 * @param {string} id
 * @returns {{ name: string, spec: string, version: string }}
 */
export const parseBunPackageId = (id) => {
    const text = String(id || '');
    const at = text.lastIndexOf('@');
    if (at <= 0) return { name: text, spec: '', version: '' };
    let name = text.slice(0, at);
    let spec = text.slice(at + 1);
    if (spec.startsWith('npm:')) {
        const inner = spec.slice(4);
        const innerAt = inner.lastIndexOf('@');
        if (innerAt > 0) {
            name = inner.slice(0, innerAt);
            spec = inner.slice(innerAt + 1);
        } else {
            name = inner;
            spec = '';
        }
    }
    return { name, spec, version: isRegistryVersion(spec) ? spec : '' };
};

/**
 * @param {Record<string, unknown>} lock
 */
export const extractLockedPackages = (lock) => {
    const packages = [];
    if (isBunLockfile(lock)) {
        for (const [key, raw] of Object.entries(lock.packages || {})) {
            if (!Array.isArray(raw)) continue;
            const id = String(raw[0] || '');
            const parsed = parseBunPackageId(id);
            const meta = raw.slice(1).find((value) => value && typeof value === 'object' && !Array.isArray(value)) || {};
            const integrity = raw.slice(1).find((value) => typeof value === 'string' && /^sha(?:256|384|512|1)-/.test(value)) || '';
            packages.push({
                format: 'bun',
                key,
                id,
                name: parsed.name,
                spec: parsed.spec,
                version: parsed.version,
                integrity,
                meta,
                entry: meta,
            });
        }
        return packages;
    }

    for (const [entryPath, entry] of Object.entries(lock?.packages || {})) {
        if (!entryPath || !entry || typeof entry !== 'object') continue;
        if (entry.link === true) continue;
        const name = typeof entry.name === 'string' && entry.name
            ? entry.name
            : entryPath.split('node_modules/').pop();
        packages.push({
            format: 'npm',
            key: entryPath,
            id: `${name}@${entry.version || ''}`,
            name,
            spec: typeof entry.resolved === 'string' ? entry.resolved : '',
            version: typeof entry.version === 'string' ? entry.version : '',
            integrity: typeof entry.integrity === 'string' ? entry.integrity : '',
            meta: entry,
            entry,
        });
    }
    return packages;
};

/**
 * Convert a Bun lockfile package key to its hoisted node_modules path.
 * Keys encode nested conflict paths by slash, scoped names as @scope/name.
 * @param {string} key
 */
export const bunKeyToNodeModulesPath = (key) => {
    const segments = String(key || '').split('/').filter(Boolean);
    const names = [];
    for (let index = 0; index < segments.length;) {
        if (segments[index].startsWith('@')) {
            if (!segments[index + 1]) return null;
            names.push(`${segments[index]}/${segments[index + 1]}`);
            index += 2;
        } else {
            names.push(segments[index]);
            index += 1;
        }
    }
    if (names.length === 0) return null;
    return names.reduce(
        (resolved, name, position) => (position === 0 ? `node_modules/${name}` : `${resolved}/node_modules/${name}`),
        '',
    );
};

/**
 * Generate every physical node_modules path Bun may use for a lockfile key.
 * Bun hoists nested dependencies to the nearest ancestor node_modules, so a
 * key like `a/b/c` can live at `node_modules/a/node_modules/c` rather than
 * only at the fully nested path.
 * @param {string} key
 */
export const bunKeyToCandidateNodeModulesPaths = (key) => {
    const segments = String(key || '').split('/').filter(Boolean);
    const names = [];
    for (let index = 0; index < segments.length;) {
        if (segments[index].startsWith('@')) {
            if (!segments[index + 1]) return [];
            names.push(`${segments[index]}/${segments[index + 1]}`);
            index += 2;
        } else {
            names.push(segments[index]);
            index += 1;
        }
    }
    if (names.length === 0) return [];
    const leaf = names[names.length - 1];
    const candidates = [];
    for (let depth = names.length - 1; depth >= 0; depth -= 1) {
        const prefix = names.slice(0, depth);
        const path = prefix.length === 0
            ? `node_modules/${leaf}`
            : `${prefix.map((name) => `node_modules/${name}`).join('/')}/node_modules/${leaf}`;
        if (!candidates.includes(path)) candidates.push(path);
    }
    return candidates;
};

/**
 * Find the parent lock entry of a bundled Bun package, validating that the
 * parent actually declares the dependency.
 * @param {Record<string, unknown[]>} packages
 * @param {string} key
 */
export const findBundledParent = (packages, key) => {
    for (const [parentKey, raw] of Object.entries(packages || {})) {
        if (parentKey === key || !key.startsWith(`${parentKey}/`) || !Array.isArray(raw)) continue;
        const childName = key.slice(parentKey.length + 1);
        if (!childName) continue;
        const parentMeta = raw.slice(1).find((value) => value && typeof value === 'object' && !Array.isArray(value)) || {};
        const declared = {
            ...(parentMeta.dependencies || {}),
            ...(parentMeta.optionalDependencies || {}),
        };
        if (Object.prototype.hasOwnProperty.call(declared, childName)) {
            return { parentKey, parentMeta, childName };
        }
    }
    return null;
};
