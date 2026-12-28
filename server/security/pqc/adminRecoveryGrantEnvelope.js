'use strict';

const { assertPqcKemAvailable, KEM_ALGORITHM } = require('./algorithms');
const hybridKem = require('./hybridKem');

// Offline transport envelope for one-time admin recovery grants.
//
// The grant token is short-lived and single-use, but it also travels through an
// operator workstation and possibly a store-and-forward handoff. Sealing it
// with the shared X25519+ML-KEM-768 hybrid KEM removes the harvest-now,
// decrypt-later exposure of the old RSA-2048 OAEP wrapper. There is no
// classical fallback: if ML-KEM is unavailable, issuance and decryption fail
// closed.
//
// Context and AAD are fixed, grant-specific domain separators so a grant
// envelope can never be opened as a field-encryption token or vice versa.

const GRANT_ENVELOPE_VERSION = 1;
const GRANT_PAYLOAD_VERSION = 1;
const GRANT_PAYLOAD_KIND = 'aura.admin-recovery-grant';
const GRANT_ENVELOPE_CONTEXT = 'aura:admin-recovery-grant:pqc1:v1';
const GRANT_ENVELOPE_AAD = 'aura:admin-recovery-grant:pqc1:aad:v1';
const GRANT_TOKEN_BYTES = 48;
const AUTHORITY_TOKEN_BYTES = 48;
const GRANT_TOKEN_MIN_BYTES = 48;
const GRANT_TOKEN_MAX_BYTES = 64;
// Unpadded base64url lengths: 48 bytes -> 64 chars, 64 bytes -> 86 chars.
const GRANT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{64,86}$/;
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_ENVELOPE_CHARS = 16_384;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const normalizeText = (value, label, maxLength = 256) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) throw new Error(`Admin recovery grant envelope requires ${label}`);
    if (text.length > maxLength) throw new Error(`Admin recovery grant envelope ${label} is too long`);
    return text;
};

const normalizeIsoTimestamp = (value, label) => {
    const date = value instanceof Date ? value : new Date(String(value || ''));
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
        throw new Error(`Admin recovery grant envelope requires a valid ${label}`);
    }
    return date.toISOString();
};

const isValidGrantToken = (token) => {
    if (typeof token !== 'string' || !GRANT_TOKEN_PATTERN.test(token)) return false;
    let decoded;
    try {
        decoded = Buffer.from(token, 'base64url');
    } catch {
        return false;
    }
    if (decoded.length < GRANT_TOKEN_MIN_BYTES || decoded.length > GRANT_TOKEN_MAX_BYTES) return false;
    // Reject non-canonical encodings whose unused trailing bits were changed.
    return decoded.toString('base64url') === token;
};

const buildGrantPayload = (input = {}) => {
    if (!isValidGrantToken(input.token)) {
        throw new Error('Admin recovery grant envelope requires a valid opaque grant token');
    }
    const grantId = normalizeText(input.grantId, 'grantId', 128);
    const subjectUserId = normalizeText(input.subjectUserId, 'subjectUserId', 128);
    const method = normalizeText(input.method || 'passkey', 'method', 32).toLowerCase();
    if (method !== 'passkey') {
        throw new Error('Admin recovery grant envelope only supports the passkey method');
    }
    const issuedAt = normalizeIsoTimestamp(input.issuedAt, 'issuedAt');
    const expiresAt = normalizeIsoTimestamp(input.expiresAt, 'expiresAt');
    if (Date.parse(expiresAt) <= Date.parse(issuedAt)) {
        throw new Error('Admin recovery grant envelope expiresAt must be after issuedAt');
    }
    return {
        version: GRANT_PAYLOAD_VERSION,
        kind: GRANT_PAYLOAD_KIND,
        token: input.token,
        grantId,
        subjectUserId,
        method,
        issuedAt,
        expiresAt,
    };
};

const validateOpenedPayload = (payload) => {
    if (!isPlainObject(payload)) {
        throw new Error('Admin recovery grant envelope payload must be an object');
    }
    if (Number(payload.version) !== GRANT_PAYLOAD_VERSION) {
        throw new Error(`Unsupported admin recovery grant payload version: ${payload.version}`);
    }
    if (payload.kind !== GRANT_PAYLOAD_KIND) {
        throw new Error('Admin recovery grant envelope payload kind is not recognized');
    }
    return buildGrantPayload(payload);
};

const assertEnvelopeTokenSyntax = (token) => {
    if (typeof token !== 'string' || !token) {
        throw new Error('Admin recovery grant envelope must be a non-empty string');
    }
    if (token.length > MAX_ENVELOPE_CHARS) {
        throw new Error('Admin recovery grant envelope is too large');
    }
    if (!token.startsWith(`${hybridKem.TOKEN_PREFIX}.`)) {
        throw new Error('Admin recovery grant envelope must use the pqc1 hybrid format');
    }
    const segments = token.split('.');
    if (segments.length !== 7) {
        throw new Error('Admin recovery grant envelope must have 7 segments');
    }
    for (const segment of segments) {
        if (!segment || !BASE64URL_SEGMENT_PATTERN.test(segment)) {
            throw new Error('Admin recovery grant envelope contains malformed segments');
        }
    }
    return token;
};

const describeGrantEnvelope = (token) => {
    assertEnvelopeTokenSyntax(token);
    const parsed = hybridKem.parseEnvelope(token);
    return {
        version: parsed.v,
        algorithm: parsed.alg,
        keyId: parsed.keyId,
    };
};

const sealGrantEnvelope = (input, { publicKeyRecord } = {}) => {
    if (!publicKeyRecord) {
        throw new Error('sealGrantEnvelope requires an operator hybrid KEM public key record');
    }
    assertPqcKemAvailable();
    const payload = buildGrantPayload(input);
    return hybridKem.sealValue(payload, {
        publicKeyRecord,
        context: GRANT_ENVELOPE_CONTEXT,
        aad: GRANT_ENVELOPE_AAD,
    });
};

const openGrantEnvelope = (token, { privateKeyRecord } = {}) => {
    if (!privateKeyRecord) {
        throw new Error('openGrantEnvelope requires an operator hybrid KEM private key record');
    }
    assertPqcKemAvailable();
    assertEnvelopeTokenSyntax(token);
    const envelope = describeGrantEnvelope(token);
    const payload = hybridKem.openValue(token, {
        privateKeyRecord,
        context: GRANT_ENVELOPE_CONTEXT,
        aad: GRANT_ENVELOPE_AAD,
    });
    return {
        payload: validateOpenedPayload(payload),
        envelope: {
            version: envelope.version,
            algorithm: envelope.algorithm,
            keyId: envelope.keyId,
        },
    };
};

module.exports = {
    GRANT_ENVELOPE_VERSION,
    GRANT_PAYLOAD_VERSION,
    GRANT_PAYLOAD_KIND,
    GRANT_ENVELOPE_CONTEXT,
    GRANT_ENVELOPE_AAD,
    GRANT_TOKEN_BYTES,
    AUTHORITY_TOKEN_BYTES,
    GRANT_TOKEN_MIN_BYTES,
    GRANT_TOKEN_MAX_BYTES,
    GRANT_TOKEN_PATTERN,
    KEM_ALGORITHM,
    isValidGrantToken,
    assertEnvelopeTokenSyntax,
    buildGrantPayload,
    sealGrantEnvelope,
    openGrantEnvelope,
    describeGrantEnvelope,
};
