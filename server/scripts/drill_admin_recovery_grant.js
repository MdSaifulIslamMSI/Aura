const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const User = require('../models/User');
const AdminRecoveryGrant = require('../models/AdminRecoveryGrant');
const AdminSecurityAuditLog = require('../models/AdminSecurityAuditLog');
const { assertPqcKemAvailable, KEM_ALGORITHM } = require('../security/pqc/algorithms');
const {
    consumeReservedRecoveryGrant,
    exchangeAdminRecoveryGrant,
    getActiveRecoveryAuthority,
    reserveRecoveryGrant,
} = require('../services/adminRecoveryGrantService');

// Local, offline rehearsal for the admin recovery-grant path.
//
// Staging is not available for every change window, and a production drill
// requires explicit approval. This drill exercises the complete flow with
// ephemeral keys, temporary files, an isolated in-memory MongoDB, and no cloud
// credentials, production data, or real operator key material. It prints only a
// non-secret report. Key bytes, grant tokens, and pqc1 envelopes stay in memory
// and are never written to the report.

const SERVER_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
const KEYGEN_SCRIPT = path.join(REPO_ROOT, 'scripts', 'security', 'pqc-keygen.mjs');
const CREATE_SCRIPT = path.join(__dirname, 'create_admin_recovery_grant.js');
const DECRYPT_SCRIPT = path.join(__dirname, 'decrypt_admin_recovery_grant.js');
const DRILL_EMAIL = 'recovery-drill@aura.invalid';
const DRILL_TICKET = 'AURA-ADMIN-RECOVERY-LOCAL-DRILL';
const DRILL_OPERATOR = 'drill-operator-one';
const DRILL_SECOND_OPERATOR = 'drill-operator-two';

const sensitiveValues = new Set();

const rememberSensitive = (value) => {
    const text = typeof value === 'string' ? value : '';
    if (text.length >= 8) sensitiveValues.add(text);
};

const redact = (value, extra = []) => {
    let text = String(value === undefined || value === null ? '' : value);
    for (const secret of [...sensitiveValues, ...extra]) {
        if (secret && String(secret).length >= 8) {
            text = text.split(String(secret)).join('[redacted]');
        }
    }
    return text.slice(0, 600);
};

const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const extractPrivateKeyStrings = (record) => {
    const values = [];
    const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
            if (key === 'privateKey' && typeof value === 'string') {
                values.push(value);
            } else if (value && typeof value === 'object') {
                visit(value);
            }
        }
    };
    visit(record);
    return values;
};

const MAX_CHILD_OUTPUT_BYTES = 1024 * 1024;

const summarizeChildDiagnostics = ({ status, signal, stdout, stderr }) => {
    const sanitizeTail = (value, length) => redact(String(value || '').slice(-length))
        .replace(/pqc1\.[A-Za-z0-9._-]+/g, '[redacted-envelope]')
        .replace(/[A-Za-z0-9_-]{40,}/g, '[redacted-token]');
    const stdoutText = String(stdout || '');
    const stderrText = String(stderr || '');
    return [
        `status=${status === null || status === undefined ? 'none' : status}`,
        `signal=${signal || 'none'}`,
        `stdoutBytes=${Buffer.byteLength(stdoutText)}`,
        `stderrBytes=${Buffer.byteLength(stderrText)}`,
        `stderrTail=${JSON.stringify(sanitizeTail(stderrText, 600))}`,
        `stdoutTail=${JSON.stringify(sanitizeTail(stdoutText, 300))}`,
    ].join(' ');
};

// Run child CLIs asynchronously rather than with spawnSync. The in-memory
// MongoDB child writes logs to a pipe drained by this process's event loop;
// blocking the event loop fills that pipe (about 64 KiB on Linux) and stalls
// mongod, which deadlocks any child CLI waiting on the database.
const runNode = (script, args, { env, input, timeout = 120_000 } = {}) => new Promise((resolve, reject) => {
    const label = path.basename(script);
    const child = spawn(process.execPath, [script, ...args], {
        cwd: REPO_ROOT,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
            child.kill('SIGKILL');
        } catch {
            // The child may already have exited.
        }
        reject(error);
    };

    const timer = setTimeout(() => {
        const diagnostics = summarizeChildDiagnostics({
            status: child.exitCode,
            signal: child.signalCode,
            stdout,
            stderr,
        });
        fail(new Error(`${label} timed out after ${timeout}ms: ${diagnostics}`));
    }, timeout);

    const appendOutput = (stream, current, chunk) => {
        const next = current + chunk;
        if (Buffer.byteLength(next) > MAX_CHILD_OUTPUT_BYTES) {
            fail(new Error(`${label} produced too much ${stream} output`));
            return current;
        }
        return next;
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
        if (!settled) stdout = appendOutput('stdout', stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
        if (!settled) stderr = appendOutput('stderr', stderr, chunk);
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
        fail(new Error(`${label} could not run: ${redact(error?.message || error)}`));
    });
    child.on('close', (status, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, signal, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
});

const buildDrillEnv = ({ mongoUri, hashSecret }) => ({
    ...process.env,
    NODE_ENV: 'test',
    DOTENV_CONFIG_QUIET: 'true',
    MONGO_URI: mongoUri,
    ADMIN_SECURITY_STATE_ENGINE_V2: 'true',
    ADMIN_PASSKEY_ENROLLMENT: 'true',
    ADMIN_PASSKEY_CHALLENGE: 'true',
    ADMIN_RECOVERY_GRANTS: 'true',
    ADMIN_ASSURANCE_ENFORCEMENT: 'true',
    ADMIN_ACTION_BOUND_ASSURANCE: 'true',
    ADMIN_REQUIRE_PASSKEY: 'true',
    ADMIN_DUO_PROVIDER: 'false',
    ADMIN_LEGACY_FACTOR_READ: 'true',
    ADMIN_SECURITY_HASH_SECRET: hashSecret,
    ADMIN_SECURITY_HASH_PROFILE: 'v2',
    ADMIN_SECURITY_HASH_LEGACY_V1_READ: 'false',
    ADMIN_SECURITY_HASH_PREVIOUS_SECRETS: '',
    ADMIN_RECOVERY_TWO_PERSON_REQUIRED: 'true',
    ADMIN_ALLOWLIST_EMAILS: DRILL_EMAIL,
    ADMIN_REQUIRE_ALLOWLIST: 'true',
    AUTH_SESSION_ALLOW_MEMORY_FALLBACK: 'false',
    MFA_ENABLED: 'true',
    MFA_PASSKEY_ENABLED: 'true',
    AUTH_WEBAUTHN_RP_ID: 'localhost',
    AUTH_WEBAUTHN_ORIGIN: 'https://localhost',
    AUTH_WEBAUTHN_USER_VERIFICATION: 'required',
});

const applyServiceEnv = (env) => {
    const keys = [
        'ADMIN_SECURITY_STATE_ENGINE_V2',
        'ADMIN_PASSKEY_ENROLLMENT',
        'ADMIN_PASSKEY_CHALLENGE',
        'ADMIN_RECOVERY_GRANTS',
        'ADMIN_ASSURANCE_ENFORCEMENT',
        'ADMIN_ACTION_BOUND_ASSURANCE',
        'ADMIN_SECURITY_HASH_SECRET',
        'ADMIN_SECURITY_HASH_PROFILE',
        'ADMIN_SECURITY_HASH_LEGACY_V1_READ',
        'ADMIN_SECURITY_HASH_PREVIOUS_SECRETS',
        'ADMIN_RECOVERY_TWO_PERSON_REQUIRED',
    ];
    const previous = {};
    for (const key of keys) {
        previous[key] = process.env[key];
        process.env[key] = env[key];
    }
    return () => {
        for (const key of keys) {
            if (previous[key] === undefined) delete process.env[key];
            else process.env[key] = previous[key];
        }
    };
};

const parseKeygenSummary = (result, label) => {
    assert(result.status === 0, `${label} key generation failed: ${redact(result.stderr)}`);
    let summary;
    try {
        summary = JSON.parse(result.stdout);
    } catch (error) {
        throw new Error(`${label} key generation produced invalid JSON metadata`);
    }
    assert(summary?.type === 'hybrid-kem', `${label} key generation returned the wrong key type`);
    assert(summary?.compact === true, `${label} key generation was not compact`);
    assert(/^pqc-[0-9a-f]{32}$/.test(summary?.keyId), `${label} key generation returned an invalid keyId`);
    return summary;
};

const loadKeyFiles = (summary, label) => {
    const privatePath = summary.privateKeyFile;
    const publicPath = summary.publicKeyFile;
    assert(typeof privatePath === 'string' && fs.existsSync(privatePath), `${label} private key file was not written`);
    assert(typeof publicPath === 'string' && fs.existsSync(publicPath), `${label} public key file was not written`);

    const privateText = fs.readFileSync(privatePath, 'utf8');
    const privateRecord = JSON.parse(privateText);
    rememberSensitive(privateText.trim());
    for (const value of extractPrivateKeyStrings(privateRecord)) rememberSensitive(value);
    const publicValues = extractPrivateKeyStrings(JSON.parse(fs.readFileSync(publicPath, 'utf8')));
    assert(publicValues.length === 0, `${label} public key file unexpectedly contains private material`);
    return { privatePath, publicPath, privateText };
};

const textContainsSecret = (text, secrets) => {
    const haystack = String(text || '');
    return secrets.some((secret) => {
        const needle = String(secret || '').trim();
        return needle.length >= 8 && haystack.includes(needle);
    });
};

const resultContainsSecret = (result, secrets) => (
    textContainsSecret(result?.stdout, secrets) || textContainsSecret(result?.stderr, secrets)
);

const stderrContainsSecret = (result, secrets) => textContainsSecret(result?.stderr, secrets);

const textContainsRememberedSecret = (value) => {
    const text = String(value || '');
    for (const secret of sensitiveValues) {
        if (secret.length >= 8 && text.includes(secret)) return true;
    }
    return false;
};

const runDrill = async () => {
    assertPqcKemAvailable();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-admin-recovery-drill-'));
    if (process.platform !== 'win32') fs.chmodSync(tempDir, 0o700);
    const hashSecret = crypto.randomBytes(32).toString('base64url');
    rememberSensitive(hashSecret);

    let memoryServer = null;
    let restoreEnv = null;
    const checks = [];
    let keyId = '';
    let grantId = '';

    try {
        memoryServer = await MongoMemoryServer.create({
            binary: { version: '7.0.11' },
            instance: { dbName: 'aura_recovery_drill', launchTimeout: 30_000 },
        });
        const mongoUri = memoryServer.getUri();
        const childEnv = buildDrillEnv({ mongoUri, hashSecret });
        restoreEnv = applyServiceEnv(childEnv);

        await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10_000 });

        const generateKey = async (label) => {
            const out = path.join(tempDir, `${label}.json`);
            const publicOut = path.join(tempDir, `${label}.pub.json`);
            const result = await runNode(KEYGEN_SCRIPT, [
                '--type', 'hybrid-kem',
                '--compact',
                '--out', out,
                '--public-out', publicOut,
            ], { env: childEnv });
            const summary = parseKeygenSummary(result, label);
            const files = loadKeyFiles(summary, label);
            assert(!resultContainsSecret(result, [files.privateText]), `${label} key generation leaked private material`);
            return { ...files, keyId: summary.keyId };
        };

        const operatorKey = await generateKey('operator-kem');
        const decoyKey = await generateKey('decoy-kem');
        keyId = operatorKey.keyId;
        checks.push('keygen-hybrid-kem');

        const user = await User.create({
            name: 'Admin Recovery Drill',
            email: DRILL_EMAIL,
            authUid: `admin-recovery-drill-${crypto.randomUUID()}`,
            isAdmin: true,
            isVerified: true,
            accountState: 'active',
        });

        const createResult = await runNode(CREATE_SCRIPT, [
            '--user-id', String(user._id),
            '--method', 'passkey',
            '--expires-in', '10m',
            '--reason', 'lost_admin_factor',
            '--ticket', DRILL_TICKET,
            '--operator', DRILL_OPERATOR,
            '--second-operator', DRILL_SECOND_OPERATOR,
            '--kem-public-key', `file:${operatorKey.publicPath}`,
            '--confirm', 'ISSUE',
        ], { env: childEnv });
        assert(
            createResult.status === 0,
            `Grant issuance failed: ${redact(createResult.stderr)}`
        );
        const envelopeLines = createResult.stdout.trim().split(/\r?\n/).filter(Boolean);
        assert(envelopeLines.length === 1, 'Grant issuance did not print exactly one envelope line');
        const envelope = envelopeLines[0];
        rememberSensitive(envelope);
        assert(envelope.startsWith('pqc1.'), 'Grant issuance did not print a pqc1 envelope');
        assert(envelope.split('.').length === 7, 'Grant issuance printed a malformed pqc1 envelope');
        assert(!stderrContainsSecret(createResult, [envelope]), 'Grant issuance leaked the sealed envelope on stderr');
        assert(
            !resultContainsSecret(createResult, [operatorKey.privateText]),
            'Grant issuance leaked operator key material'
        );

        const storedBeforeDecrypt = await AdminRecoveryGrant.findOne({
            subjectUser: user._id,
            state: 'active',
        }).select('+tokenHash +authorityHash +boundSessionHash').lean();
        assert(storedBeforeDecrypt, 'Grant issuance did not persist an active grant');
        grantId = storedBeforeDecrypt.grantId;
        assert(storedBeforeDecrypt.envelopeVersion === 1, 'Grant envelope version metadata is wrong');
        assert(storedBeforeDecrypt.envelopeAlgorithm === KEM_ALGORITHM, 'Grant envelope algorithm metadata is wrong');
        assert(storedBeforeDecrypt.envelopeKeyId === operatorKey.keyId, 'Grant envelope keyId metadata is wrong');
        assert(storedBeforeDecrypt.tokenHashVersion === 'v2', 'Grant token hash is not v2');
        assert(storedBeforeDecrypt.operatorHashVersion === 'v2', 'Grant operator hash is not v2');
        assert(storedBeforeDecrypt.secondOperatorHashVersion === 'v2', 'Grant second-operator hash is not v2');
        assert(storedBeforeDecrypt.ticketHashVersion === 'v2', 'Grant ticket hash is not v2');
        assert(
            !JSON.stringify(storedBeforeDecrypt).includes(envelope),
            'The database stored the sealed grant envelope'
        );
        checks.push('issue-sealed-envelope', 'database-metadata-only');

        const auditBeforeDecrypt = await AdminSecurityAuditLog.findOne({
            event: 'admin_recovery_grant_issued',
            grantId,
        }).lean();
        assert(auditBeforeDecrypt?.outcome === 'issued', 'Grant issuance audit event is missing');
        assert(!JSON.stringify(auditBeforeDecrypt).includes(envelope), 'Issuance audit stored the sealed envelope');
        checks.push('issue-audit-recorded');

        const envelopePath = path.join(tempDir, 'grant.pqc');
        fs.writeFileSync(envelopePath, `${envelope}\n`, { encoding: 'utf8', mode: 0o600 });

        const decryptResult = await runNode(DECRYPT_SCRIPT, [
            '--envelope-file', envelopePath,
            '--kem-private-key', `file:${operatorKey.privatePath}`,
        ], { env: childEnv });
        assert(decryptResult.status === 0, `Grant decryption failed: ${redact(decryptResult.stderr)}`);
        const token = decryptResult.stdout.trim();
        rememberSensitive(token);
        assert(/^[A-Za-z0-9_-]+$/.test(token), 'Decrypted token is not base64url');
        assert(Buffer.from(token, 'base64url').toString('base64url') === token, 'Decrypted token is not canonical base64url');
        assert(Buffer.from(token, 'base64url').length === 48, 'Decrypted token is not 48 bytes');
        assert(!stderrContainsSecret(decryptResult, [token, envelope]), 'Grant decryption leaked token or envelope on stderr');
        assert(!textContainsSecret(createResult.stderr, [token]), 'Grant issuance leaked the token on stderr');
        let metadata;
        try {
            metadata = JSON.parse(decryptResult.stderr);
        } catch (error) {
            throw new Error('Grant decryption did not write JSON metadata to stderr');
        }
        assert(metadata?.keyId === operatorKey.keyId, 'Decrypted metadata keyId mismatch');
        assert(metadata?.grantId === grantId, 'Decrypted metadata grantId mismatch');
        assert(metadata?.subjectUserId === String(user._id), 'Decrypted metadata subject mismatch');
        assert(metadata?.method === 'passkey', 'Decrypted metadata method mismatch');
        assert(metadata?.expired === false, 'Fresh drill grant is already expired');
        assert(!JSON.stringify(metadata).includes(token), 'Decrypt metadata leaked the token');
        assert(
            !JSON.stringify(storedBeforeDecrypt).includes(token),
            'The database stored the plaintext grant token'
        );
        checks.push('decrypt-local');

        const wrongKeyResult = await runNode(DECRYPT_SCRIPT, [
            '--envelope-file', envelopePath,
            '--kem-private-key', `file:${decoyKey.privatePath}`,
        ], { env: childEnv });
        assert(wrongKeyResult.status !== 0, 'Decryption accepted the wrong operator key');
        assert(wrongKeyResult.stdout.trim() === '', 'Wrong-key decryption printed a token');
        assert(!resultContainsSecret(wrongKeyResult, [token, envelope]), 'Wrong-key failure leaked secret material');

        const envelopeParts = envelope.split('.');
        envelopeParts[6] = `${envelopeParts[6][0] === 'A' ? 'B' : 'A'}${envelopeParts[6].slice(1)}`;
        const tamperedEnvelope = envelopeParts.join('.');
        const tamperedPath = path.join(tempDir, 'grant-tampered.pqc');
        fs.writeFileSync(tamperedPath, `${tamperedEnvelope}\n`, { encoding: 'utf8', mode: 0o600 });
        const tamperedResult = await runNode(DECRYPT_SCRIPT, [
            '--envelope-file', tamperedPath,
            '--kem-private-key', `file:${operatorKey.privatePath}`,
        ], { env: childEnv });
        assert(tamperedResult.status !== 0, 'Decryption accepted a tampered envelope');
        assert(tamperedResult.stdout.trim() === '', 'Tampered-envelope decryption printed a token');
        assert(
            !resultContainsSecret(tamperedResult, [token, envelope, tamperedEnvelope]),
            'Tampered-envelope failure leaked secret material'
        );
        checks.push('wrong-key-rejected', 'tampered-envelope-rejected');

        const otherUser = {
            _id: new mongoose.Types.ObjectId(),
            adminSecurityVersion: 0,
        };
        const crossUser = await exchangeAdminRecoveryGrant({
            plaintextToken: token,
            user: otherUser,
            sessionId: 'drill-cross-user-session',
        });
        assert(crossUser === null, 'Grant exchange accepted a different subject user');
        checks.push('cross-user-rejected');

        const sessionId = `drill-session-${crypto.randomUUID()}`;
        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken: token,
            user,
            sessionId,
        });
        assert(exchanged?.grant?.grantId === grantId, 'Grant exchange failed');
        assert(exchanged.authority !== token, 'Grant authority reused the grant token');
        assert(Buffer.from(exchanged.authority, 'base64url').length === 48, 'Grant authority is not 48 bytes');
        rememberSensitive(exchanged.authority);

        const storedAfterExchange = await AdminRecoveryGrant.findById(storedBeforeDecrypt._id)
            .select('+tokenHash +authorityHash +boundSessionHash').lean();
        assert(storedAfterExchange.state === 'exchanged', 'Grant state did not transition to exchanged');
        assert(storedAfterExchange.authorityHashVersion === 'v2', 'Authority hash version is not v2');
        assert(storedAfterExchange.boundSessionHashVersion === 'v2', 'Session hash version is not v2');
        assert(storedAfterExchange.authorityHash?.length === 96, 'Authority hash is not HMAC-SHA384 hex');
        assert(storedAfterExchange.boundSessionHash?.length === 96, 'Session hash is not HMAC-SHA384 hex');
        const storedAfterExchangeJson = JSON.stringify(storedAfterExchange);
        assert(!storedAfterExchangeJson.includes(token), 'Database stored plaintext token after exchange');
        assert(!storedAfterExchangeJson.includes(exchanged.authority), 'Database stored plaintext authority after exchange');
        checks.push('exchange-once', 'session-binding');

        const replay = await exchangeAdminRecoveryGrant({
            plaintextToken: token,
            user,
            sessionId: `${sessionId}-replay`,
        });
        assert(replay === null, 'Grant replay was accepted');

        const wrongSession = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: `${sessionId}-wrong`,
        });
        assert(wrongSession === null, 'Authority was accepted for a different session');

        const activeAuthority = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId,
        });
        assert(activeAuthority?.grantId === grantId, 'Active authority lookup failed');
        checks.push('replay-rejected', 'authority-lookup');

        const [firstReserve, secondReserve] = await Promise.all([
            reserveRecoveryGrant({ grantId, user }),
            reserveRecoveryGrant({ grantId, user }),
        ]);
        const reservations = [firstReserve, secondReserve].filter(Boolean);
        assert(reservations.length === 1, 'Grant reservation was not exactly-once');
        assert(reservations[0]?.state === 'consuming', 'Grant was not reserved for consumption');
        checks.push('reserve-exactly-once');

        const consumed = await consumeReservedRecoveryGrant({ grantId, user });
        assert(consumed?.state === 'consumed', 'Grant was not consumed');
        const storedAfterConsume = await AdminRecoveryGrant.findById(storedBeforeDecrypt._id)
            .select('+tokenHash +authorityHash +boundSessionHash').lean();
        assert(storedAfterConsume.state === 'consumed', 'Grant final state is not consumed');
        assert(storedAfterConsume.authorityHash === undefined, 'Consumed grant retained an authority hash');
        assert(storedAfterConsume.boundSessionHash === undefined, 'Consumed grant retained a session hash');
        assert(
            await getActiveRecoveryAuthority({ authority: exchanged.authority, user, sessionId }) === null,
            'Consumed grant authority remained active'
        );
        assert(await reserveRecoveryGrant({ grantId, user }) === null, 'Consumed grant could be reserved again');
        checks.push('consume-and-clear-authority');

        const report = {
            drill: 'admin_recovery_grant_local',
            status: 'passed',
            scope: 'ephemeral-keys-temp-files-in-memory-mongo-no-cloud-calls',
            environment: {
                node: process.version,
                openssl: process.versions.openssl,
                platform: process.platform,
            },
            algorithm: KEM_ALGORITHM,
            keyId,
            grantId,
            checks,
            secretsInOutput: false,
            completedAt: new Date().toISOString(),
        };
        assert(
            !textContainsRememberedSecret(JSON.stringify(report)),
            'Drill report contains sensitive material'
        );
        return report;
    } finally {
        if (restoreEnv) restoreEnv();
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect().catch(() => {});
        }
        if (memoryServer) {
            await memoryServer.stop().catch(() => {});
        }
        try {
            fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
            // Ephemeral files only; the drill result already reflects the flow.
        }
    }
};

const main = async () => {
    try {
        const report = await runDrill();
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
        console.error(`Local admin recovery grant drill failed: ${redact(error?.message || error)}`);
        process.exitCode = 1;
    }
};

if (require.main === module) {
    main();
}

module.exports = { main, runDrill };
