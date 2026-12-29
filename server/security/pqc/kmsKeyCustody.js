'use strict';

// KMS custody for PQC operator private keys.
//
// AWS KMS cannot hold an X25519+ML-KEM-768 hybrid private key directly. Instead
// the compact JSON key record (3,599 bytes compact JSON, under KMS Encrypt's
// 4,096-byte plaintext limit) is encrypted with a customer-managed symmetric KMS key and
// stored as a ciphertext envelope. The private key plaintext exists only in the
// caller's process after Decrypt; the stored file/SSM parameter only ever holds
// KMS ciphertext. A kms: reference binds the ciphertext envelope to the KMS key
// it was wrapped with and fails closed on malformed envelopes or decrypt
// errors. Version 2 also binds every wrap/unwrap to a fixed KMS
// EncryptionContext so ciphertext cannot be repurposed by another KMS caller
// that shares the key without supplying the same context. Version 1 envelopes
// remain readable for migration; new writes always use version 2. There is no
// plaintext fallback.

const KMS_WRAPPED_KEY_VERSION = 2;
const KMS_WRAPPED_KEY_KIND = 'aura.pqc.kms-wrapped-key';
const KMS_ENCRYPT_MAX_BYTES = 4096;
const KMS_CIPHERTEXT_MAX_BYTES = 64 * 1024;
const KMS_ENCRYPTION_CONTEXT = Object.freeze({
    purpose: 'aura.pqc.kms-wrapped-key',
    schema: 'v2',
});
const KMS_SUPPORTED_WRAPPED_KEY_VERSIONS = new Set([1, KMS_WRAPPED_KEY_VERSION]);

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const normalizeKmsKeyId = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) throw new Error('KMS-wrapped PQC key requires a KMS key id, ARN, or alias');
    if (text.length > 2048) throw new Error('KMS-wrapped PQC key KMS key id is too long');
    return text;
};

const decodeBase64Ciphertext = (value) => {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('KMS-wrapped PQC key envelope is missing ciphertext');
    }
    const text = value.trim();
    if (text.length > KMS_CIPHERTEXT_MAX_BYTES) {
        throw new Error('KMS-wrapped PQC key envelope ciphertext is too large');
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
        throw new Error('KMS-wrapped PQC key envelope ciphertext is not valid base64');
    }
    const decoded = Buffer.from(text, 'base64');
    if (!decoded.length || decoded.toString('base64') !== text) {
        throw new Error('KMS-wrapped PQC key envelope ciphertext is not canonical base64');
    }
    return decoded;
};

const decodeKmsKeyEnvelope = (text, { source = 'KMS' } = {}) => {
    let parsed;
    try {
        parsed = JSON.parse(String(text || ''));
    } catch (error) {
        throw new Error(`KMS-wrapped PQC key from ${source} is not valid JSON: ${error.message}`);
    }
    if (!isPlainObject(parsed)) {
        throw new Error(`KMS-wrapped PQC key from ${source} must be a JSON object`);
    }
    const version = parsed.version;
    if (
        typeof version !== 'number'
        || !Number.isInteger(version)
        || !KMS_SUPPORTED_WRAPPED_KEY_VERSIONS.has(version)
    ) {
        throw new Error(`KMS-wrapped PQC key from ${source} has unsupported version ${parsed.version}`);
    }
    if (parsed.kind !== KMS_WRAPPED_KEY_KIND) {
        throw new Error(`KMS-wrapped PQC key from ${source} has unrecognized envelope kind`);
    }
    return {
        version,
        kind: KMS_WRAPPED_KEY_KIND,
        kmsKeyId: normalizeKmsKeyId(parsed.kmsKeyId),
        ciphertext: decodeBase64Ciphertext(parsed.ciphertext),
    };
};

const loadKmsClientModule = () => {
    const { KMSClient, EncryptCommand, DecryptCommand } = require('@aws-sdk/client-kms');
    return { KMSClient, EncryptCommand, DecryptCommand };
};

/**
 * Wrap a PQC key record (normally the compact form) with AWS KMS Encrypt.
 * Returns the JSON envelope to store; private key plaintext is never returned.
 */
const wrapKeyRecordWithKms = async (record, { kmsKeyId, kmsClient = null } = {}) => {
    if (!isPlainObject(record)) throw new Error('KMS-wrapped PQC key requires a key record object');
    const keyId = normalizeKmsKeyId(kmsKeyId);
    const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
    if (plaintext.length > KMS_ENCRYPT_MAX_BYTES) {
        throw new Error(
            `PQC key record is ${plaintext.length} bytes; KMS Encrypt accepts at most ${KMS_ENCRYPT_MAX_BYTES}. Use the compact key record.`
        );
    }
    const { KMSClient, EncryptCommand } = loadKmsClientModule();
    const client = kmsClient || new KMSClient({});
    let response;
    try {
        response = await client.send(new EncryptCommand({
            KeyId: keyId,
            Plaintext: plaintext,
            EncryptionContext: { ...KMS_ENCRYPTION_CONTEXT },
        }));
    } catch (error) {
        throw new Error(`KMS Encrypt failed for PQC key record: ${error?.message || 'unknown KMS error'}`);
    }
    const blob = response?.CiphertextBlob;
    if (!blob || !Buffer.from(blob).length) {
        throw new Error('KMS Encrypt returned no ciphertext for PQC key record');
    }
    // Prefer the canonical key ARN returned by KMS so retargeting an alias
    // later cannot make an already-wrapped envelope undecryptable.
    const storedKeyId = normalizeKmsKeyId(response?.KeyId || keyId);
    return {
        version: KMS_WRAPPED_KEY_VERSION,
        kind: KMS_WRAPPED_KEY_KIND,
        kmsKeyId: storedKeyId,
        ciphertext: Buffer.from(blob).toString('base64'),
    };
};

/**
 * Decrypt a KMS-wrapped PQC key envelope and parse the JSON key record.
 * Errors never include ciphertext or plaintext bytes.
 */
const unwrapKeyRecordFromKms = async (text, { kmsClient = null, source = 'KMS' } = {}) => {
    const envelope = decodeKmsKeyEnvelope(text, { source });
    const { KMSClient, DecryptCommand } = loadKmsClientModule();
    const client = kmsClient || new KMSClient({});
    let response;
    const decryptInput = {
        CiphertextBlob: envelope.ciphertext,
        KeyId: envelope.kmsKeyId,
    };
    if (envelope.version >= 2) {
        decryptInput.EncryptionContext = { ...KMS_ENCRYPTION_CONTEXT };
    }
    try {
        response = await client.send(new DecryptCommand(decryptInput));
    } catch (error) {
        throw new Error(`KMS Decrypt failed for PQC key from ${source}: ${error?.message || 'unknown KMS error'}`);
    }
    const plaintext = response?.Plaintext;
    if (!plaintext || !Buffer.from(plaintext).length) {
        throw new Error(`KMS Decrypt returned no plaintext for PQC key from ${source}`);
    }
    const plaintextBytes = Buffer.from(plaintext);
    if (plaintextBytes.length > KMS_ENCRYPT_MAX_BYTES) {
        throw new Error(`KMS Decrypt returned an oversized PQC key record from ${source}`);
    }
    let parsed;
    try {
        parsed = JSON.parse(plaintextBytes.toString('utf8'));
    } catch (error) {
        throw new Error(`KMS-decrypted PQC key from ${source} is not valid JSON: ${error.message}`);
    }
    if (!isPlainObject(parsed)) {
        throw new Error(`KMS-decrypted PQC key from ${source} must be a JSON object`);
    }
    return parsed;
};

module.exports = {
    KMS_WRAPPED_KEY_VERSION,
    KMS_WRAPPED_KEY_KIND,
    KMS_ENCRYPT_MAX_BYTES,
    KMS_CIPHERTEXT_MAX_BYTES,
    KMS_ENCRYPTION_CONTEXT,
    decodeBase64Ciphertext,
    decodeKmsKeyEnvelope,
    wrapKeyRecordWithKms,
    unwrapKeyRecordFromKms,
};
