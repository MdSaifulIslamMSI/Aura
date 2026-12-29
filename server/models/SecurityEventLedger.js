const mongoose = require('mongoose');

// Phase 5B: tamper-evident security event ledger. Each record is individually
// signed (HMAC) and hash-chained to its predecessor via a monotonic sequence
// number, so DB-only tampering (edit, delete, reorder, splice) is detectable.
const securityEventLedgerSchema = new mongoose.Schema({
    seq: { type: Number, required: true, unique: true, index: true },
    // Version 2 binds nested payload fields into the HMAC chain with recursive
    // canonicalization. Version 1 (records written before v2, field absent) is
    // still verifiable for dual-read compatibility.
    integrityVersion: { type: Number, required: false, enum: [1, 2] },
    eventId: { type: String, required: true, index: true },
    prevHash: { type: String, required: true },
    hash: { type: String, required: true, index: true },
    signature: { type: String, required: true },
    // Additive hybrid PQC layer. Records written before PQC rollout omit these
    // fields and remain valid under the HMAC-only chain (dual-read).
    pqcSignature: { type: String, required: false },
    pqcKeyId: { type: String, required: false, index: true },
    pqcAlgorithm: { type: String, required: false },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
}, { timestamps: true });

securityEventLedgerSchema.index({ createdAt: -1 });

module.exports = mongoose.model('SecurityEventLedger', securityEventLedgerSchema);
