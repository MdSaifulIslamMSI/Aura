const { z } = require('zod');
const PHONE_REGEX = /^\+?\d{10,15}$/;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const DESKTOP_HANDOFF_REQUEST_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isValidProfileDate = (value) => {
    if (value === '' || value === null) return true;
    if (typeof value !== 'string') return false;
    if (!DATE_ONLY_REGEX.test(value) && Number.isNaN(Date.parse(value))) return false;
    const parsed = new Date(value);
    return !Number.isNaN(parsed.getTime()) && parsed.getTime() <= Date.now();
};

const loginSchema = z.object({
    body: z.object({
        email: z.string()
            .trim()
            .optional()
            .refine((value) => !value || z.string().email().safeParse(value).success, 'Invalid email address'),
        name: z.string().trim().max(100, 'Name is too long').optional(),
        avatar: z.string()
            .trim()
            .max(2048, 'Avatar URL is too long')
            .optional()
            .refine((value) => !value || z.string().url().safeParse(value).success, 'Invalid avatar URL'),
        providerIds: z.array(z.string().trim().min(1).max(64)).max(16, 'Too many provider identities').optional(),
        phone: z.string()
            .trim()
            .optional()
            .refine((value) => !value || PHONE_REGEX.test(value), 'Invalid phone number'),
        flowToken: z.string().trim().max(4096, 'Invalid login assurance token').optional(),
        desktopHandoffRequestId: z.string()
            .trim()
            .regex(DESKTOP_HANDOFF_REQUEST_ID_REGEX, 'Invalid desktop handoff request')
            .optional(),
    }),
});

const updateProfileSchema = z.object({
    body: z.object({
        name: z.string().trim().min(2, 'Name must be at least 2 characters').max(50, 'Name too long').optional(),
        phone: z.string().trim().regex(PHONE_REGEX, 'Invalid phone number').or(z.literal('')).optional(),
        avatar: z.string().url().optional().or(z.literal('')),
        gender: z.enum(['male', 'female', 'other', 'prefer-not-to-say', '']).optional(),
        dob: z.union([z.string().trim(), z.null()])
            .refine(isValidProfileDate, 'Date of birth must be a valid date that is not in the future')
            .optional(),
        bio: z.string().trim().max(200).optional().or(z.literal('')),
        version: z.coerce.number().int().nonnegative().optional(),
    }).strict().refine(data => Object.keys(data).length > 0, {
        message: 'At least one field must be provided to update',
    }),
});

const addressSchema = z.object({
    body: z.object({
        address: z.string().trim().min(5, 'Address must be at least 5 characters').max(200),
        city: z.string().trim().min(2, 'City is required').max(50),
        state: z.string().trim().min(2, 'State is required').max(50),
        pincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, 'Invalid Indian PIN code (6 digits)'),
        name: z.string().trim().min(2).max(80),
        phone: z.string().trim().regex(PHONE_REGEX, 'Invalid phone number'),
        type: z.enum(['home', 'work', 'other']).default('home'),
        isDefault: z.boolean().default(false),
    }).strict(),
});

const addressIdSchema = z.string().trim().regex(/^[a-f0-9]{24}$/i, 'Invalid address id');

const addressUpdateSchema = addressSchema.extend({
    params: z.object({
        addressId: addressIdSchema,
    }).strict(),
});

const addressDeleteSchema = z.object({
    body: z.object({}).strict().optional(),
    params: z.object({
        addressId: addressIdSchema,
    }).strict(),
});

const activateSellerSchema = z.object({
    body: z.object({
        acceptTerms: z.boolean().refine((value) => value === true, 'acceptTerms must be true'),
    }).strict(),
});

const deactivateSellerSchema = z.object({
    body: z.object({
        confirmDeactivation: z.boolean().refine((value) => value === true, 'confirmDeactivation must be true'),
    }).strict(),
});

module.exports = {
    loginSchema,
    updateProfileSchema,
    addressSchema,
    addressUpdateSchema,
    addressDeleteSchema,
    activateSellerSchema,
    deactivateSellerSchema,
};
