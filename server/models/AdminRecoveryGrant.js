const mongoose = require('mongoose');

const adminRecoveryGrantSchema = new mongoose.Schema({
    grantId: { type: String, required: true, unique: true, index: true, immutable: true },
    tokenHash: { type: String, required: true, unique: true, index: true, immutable: true, select: false },
    tokenHashVersion: { type: String, default: '', immutable: true, maxlength: 16 },
    subjectUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true, immutable: true },
    subjectAuthUidHash: { type: String, default: '', immutable: true },
    subjectAuthUidHashVersion: { type: String, default: '', immutable: true, maxlength: 16 },
    purpose: {
        type: String,
        enum: ['ADMIN_FACTOR_ENROLLMENT'],
        default: 'ADMIN_FACTOR_ENROLLMENT',
        required: true,
        immutable: true,
    },
    allowedMethods: {
        type: [String],
        enum: ['passkey'],
        default: ['passkey'],
        immutable: true,
    },
    state: {
        type: String,
        enum: ['active', 'exchanged', 'consuming', 'consumed', 'revoked'],
        default: 'active',
        required: true,
        index: true,
    },
    adminSecurityVersion: { type: Number, required: true, min: 0, immutable: true },
    operatorHash: { type: String, required: true, immutable: true },
    operatorHashVersion: { type: String, default: '', immutable: true, maxlength: 16 },
    secondOperatorHash: { type: String, default: '', immutable: true },
    secondOperatorHashVersion: { type: String, default: '', immutable: true, maxlength: 16 },
    ticketHash: { type: String, default: '', immutable: true },
    ticketHashVersion: { type: String, default: '', immutable: true, maxlength: 16 },
    reasonCode: { type: String, required: true, maxlength: 120, immutable: true },
    boundSessionHash: { type: String, default: '', select: false },
    boundSessionHashVersion: { type: String, default: '', maxlength: 16 },
    authorityHash: { type: String, unique: true, sparse: true, index: true, select: false },
    authorityHashVersion: { type: String, default: '', maxlength: 16 },
    authorityExpiresAt: { type: Date, default: null },
    envelopeVersion: { type: Number, default: null },
    envelopeAlgorithm: { type: String, default: '', maxlength: 64 },
    envelopeKeyId: { type: String, default: '', maxlength: 128 },
    issuedAt: { type: Date, default: Date.now, required: true, immutable: true },
    exchangedAt: { type: Date, default: null },
    consumingAt: { type: Date, default: null },
    consumedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true, immutable: true },
}, { timestamps: true });

adminRecoveryGrantSchema.index({ subjectUser: 1, state: 1, expiresAt: 1 });
adminRecoveryGrantSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('AdminRecoveryGrant', adminRecoveryGrantSchema);
