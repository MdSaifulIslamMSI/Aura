import enMessages from './messages/reviewed/en.json';

export const catalogs = {
    en: enMessages,
};

const catalogLoaders = {
    ar: () => import('./messages/reviewed/ar.json').then((module) => module.default),
    as: () => import('./messages/reviewed/as.json').then((module) => module.default),
    bn: () => import('./messages/reviewed/bn.json').then((module) => module.default),
    de: () => import('./messages/reviewed/de.json').then((module) => module.default),
    en: () => Promise.resolve(enMessages),
    'en-XA': () => import('./messages/reviewed/en-XA.json').then((module) => module.default),
    es: () => import('./messages/reviewed/es.json').then((module) => module.default),
    fr: () => import('./messages/reviewed/fr.json').then((module) => module.default),
    gu: () => import('./messages/reviewed/gu.json').then((module) => module.default),
    hi: () => import('./messages/reviewed/hi.json').then((module) => module.default),
    ja: () => import('./messages/reviewed/ja.json').then((module) => module.default),
    kn: () => import('./messages/reviewed/kn.json').then((module) => module.default),
    ml: () => import('./messages/reviewed/ml.json').then((module) => module.default),
    mr: () => import('./messages/reviewed/mr.json').then((module) => module.default),
    or: () => import('./messages/reviewed/or.json').then((module) => module.default),
    pa: () => import('./messages/reviewed/pa.json').then((module) => module.default),
    pt: () => import('./messages/reviewed/pt.json').then((module) => module.default),
    sa: () => import('./messages/reviewed/sa.json').then((module) => module.default),
    te: () => import('./messages/reviewed/te.json').then((module) => module.default),
    ur: () => import('./messages/reviewed/ur.json').then((module) => module.default),
    zh: () => import('./messages/reviewed/zh.json').then((module) => module.default),
};

const catalogPromises = {};

export const loadCatalog = async (language = 'en') => {
    const resolvedLanguage = catalogLoaders[language] ? language : 'en';
    if (catalogs[resolvedLanguage]) return catalogs[resolvedLanguage];

    catalogPromises[resolvedLanguage] ||= catalogLoaders[resolvedLanguage]().then((messages) => {
        catalogs[resolvedLanguage] = messages;
        return messages;
    }).catch((error) => {
        delete catalogPromises[resolvedLanguage];
        throw error;
    });

    return catalogPromises[resolvedLanguage];
};

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

const parseBooleanEnv = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (TRUE_VALUES.has(normalized)) return true;
    if (FALSE_VALUES.has(normalized)) return false;
    return fallback;
};

export const isFormatJsEnabled = () => parseBooleanEnv(
    import.meta.env.VITE_I18N_FORMATJS_ENABLED,
    true
);

export const resolveFormatJsLanguage = (language = 'en') => (
    isFormatJsEnabled() && catalogLoaders[language] ? language : 'en'
);
