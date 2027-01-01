const mongoose = require('mongoose');

const { defineEncryptedField } = require('./utils/encryptedField');

const otpSessionSchema = new mongoose.Schema({
    identityKey: {
        type: String,
        required: true,
        index: true,
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true,
    },
    purpose: {
        type: String,
        enum: ['signup', 'login', 'forgot-password', 'payment-challenge'],
        required: true,
        index: true,
    },
    otpHash: {
        type: String,
        required: true,
        select: false,
    },
    // Random per-issue nonce bound into the v2 OTP HMAC. Any hash copied to a
    // different session no longer verifies.
    contextId: {
        type: String,
        required: true,
        trim: true,
        maxlength: 128,
    },
    expiresAt: {
        type: Date,
        required: true,
    },
    // Set atomically by the single-use consume update. A consumed session is
    // never re-usable even if a concurrent verify request still holds a read.
    consumedAt: {
        type: Date,
        default: null,
    },
    attempts: {
        type: Number,
        default: 0,
    },
    lockedUntil: {
        type: Date,
        default: null,
    },
    lastSentAt: {
        type: Date,
        default: Date.now,
    },
    requestMeta: {
        ip: { type: String, default: '' },
        userAgent: { type: String, default: '' },
        location: { type: String, default: '' },
        requestId: { type: String, default: '' },
        deviceId: { type: String, default: '' },
        deviceSessionHash: { type: String, default: '' },
        deviceMethod: { type: String, default: '' },
        credentialUid: { type: String, default: '' },
    },
}, { timestamps: true });

otpSessionSchema.index({ identityKey: 1, purpose: 1 }, { unique: true });
otpSessionSchema.index({ user: 1, purpose: 1 }, { unique: true });
otpSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// PII at rest: client network metadata is encrypted; hashes and opaque ids stay plaintext.
defineEncryptedField(otpSessionSchema, 'requestMeta.ip');
defineEncryptedField(otpSessionSchema, 'requestMeta.userAgent');
defineEncryptedField(otpSessionSchema, 'requestMeta.location');

module.exports = mongoose.model('OtpSession', otpSessionSchema);
