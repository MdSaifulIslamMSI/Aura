const fs = require('fs');
const path = require('path');
const { assertPqcKemAvailable } = require('../security/pqc/algorithms');
const { PqcKeyRegistry } = require('../security/pqc/keyRegistry');
const {
    assertEnvelopeTokenSyntax,
    openGrantEnvelope,
} = require('../security/pqc/adminRecoveryGrantEnvelope');

const KEM_PRIVATE_KEY_ENV = 'ADMIN_RECOVERY_GRANT_KEM_PRIVATE_KEY_REF';
const MAX_ENVELOPE_FILE_BYTES = 64 * 1024;

const parseArgs = (argv = []) => {
    const values = {};
    for (let index = 0; index < argv.length; index += 1) {
        const current = String(argv[index] || '');
        if (!current.startsWith('--')) continue;
        const equalIndex = current.indexOf('=');
        const rawKey = equalIndex === -1 ? current.slice(2) : current.slice(2, equalIndex);
        const inlineValue = equalIndex === -1 ? undefined : current.slice(equalIndex + 1);
        const next = argv[index + 1];
        values[rawKey] = inlineValue !== undefined
            ? inlineValue
            : (next && !String(next).startsWith('--') ? argv[++index] : true);
    }
    return values;
};

const redactMessage = (error, sensitiveValues = []) => {
    let message = String(error?.message || error || 'Unknown error');
    for (const value of sensitiveValues) {
        const text = String(value || '');
        if (text.length >= 8) {
            message = message.split(text).join('[redacted]');
        }
    }
    return message.slice(0, 500);
};

const resolvePrivateKeyReference = (args, env = process.env) => {
    const flag = args['kem-private-key'];
    if (flag === true) throw new Error('--kem-private-key requires a key reference value');
    if (typeof flag === 'string' && flag.trim()) return flag.trim();
    const envValue = String(env[KEM_PRIVATE_KEY_ENV] || '').trim();
    if (envValue) return envValue;
    throw new Error(`--kem-private-key is required (or set ${KEM_PRIVATE_KEY_ENV})`);
};

const readEnvelopeInput = (args) => {
    const fileArg = args['envelope-file'];
    if (fileArg === true) throw new Error('--envelope-file requires a path');
    if (typeof fileArg === 'string' && fileArg.trim() && fileArg.trim() !== '-') {
        const resolved = path.resolve(fileArg.trim());
        // Stat and read through one descriptor so a swap between the isFile/size
        // check and the read cannot substitute a different file.
        const fd = fs.openSync(resolved, 'r');
        let text;
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile()) throw new Error('Envelope file is not a regular file');
            if (stat.size > MAX_ENVELOPE_FILE_BYTES) throw new Error('Envelope file is too large');
            text = fs.readFileSync(fd, 'utf8').trim();
        } finally {
            fs.closeSync(fd);
        }
        if (!text) throw new Error('Envelope file is empty');
        return text;
    }
    if (process.stdin.isTTY) {
        throw new Error('Provide --envelope-file <path> or pipe the pqc1 envelope on stdin');
    }
    const text = fs.readFileSync(0, 'utf8').trim();
    if (!text) throw new Error('No admin recovery grant envelope was provided on stdin');
    return text;
};

const decryptGrantEnvelopeFromInput = async ({ envelopeText, privateKeyRef }) => {
    assertPqcKemAvailable();
    assertEnvelopeTokenSyntax(envelopeText);
    const keyRegistry = new PqcKeyRegistry();
    const privateKeyRecord = await keyRegistry.load('hybrid-kem', privateKeyRef);
    const { payload, envelope } = openGrantEnvelope(envelopeText, { privateKeyRecord });
    return {
        token: payload.token,
        metadata: {
            envelopeVersion: envelope.version,
            algorithm: envelope.algorithm,
            keyId: envelope.keyId,
            grantId: payload.grantId,
            subjectUserId: payload.subjectUserId,
            method: payload.method,
            issuedAt: payload.issuedAt,
            expiresAt: payload.expiresAt,
            expired: Date.now() > Date.parse(payload.expiresAt),
        },
    };
};

const main = async () => {
    const args = parseArgs(process.argv.slice(2));
    let envelopeText = '';
    let privateKeyRef = '';
    try {
        privateKeyRef = resolvePrivateKeyReference(args);
        envelopeText = readEnvelopeInput(args);
        const { token, metadata } = await decryptGrantEnvelopeFromInput({ envelopeText, privateKeyRef });
        console.error(JSON.stringify(metadata, null, 2));
        process.stdout.write(`${token}\n`);
    } catch (error) {
        throw new Error(redactMessage(error, [envelopeText, privateKeyRef]));
    }
};

if (require.main === module) {
    main().catch((error) => {
        console.error(`Admin recovery grant decryption failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    KEM_PRIVATE_KEY_ENV,
    decryptGrantEnvelopeFromInput,
    main,
    parseArgs,
    readEnvelopeInput,
    redactMessage,
    resolvePrivateKeyReference,
};
