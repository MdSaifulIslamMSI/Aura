# Localization Human Review Queue

The ICU migration promotes stable UI copy into reviewed catalogs without sending it through runtime translation. This file separates true action items from native-review audit coverage so the queue stays usable instead of becoming a raw per-id spreadsheet.

## Summary

- Stable ICU message IDs: 3701
- Former raw review rows: 89360
- Actionable grouped queue entries: 129
- Actionable affected locale-message pairs: 1030
- Native-review audit grouped entries: 4396
- Native-review audit affected locale-message pairs: 88330
- High-risk actionable entries: 49 (458 affected pairs)
- Medium-risk actionable entries: 32 (257 affected pairs)
- Low-risk actionable entries: 48 (315 affected pairs)

## Actionable Queue By Locale

- `bn`: 42 grouped entries / 45 affected pairs
- `hi`: 41 grouped entries / 45 affected pairs
- `te`: 47 grouped entries / 51 affected pairs
- `mr`: 43 grouped entries / 47 affected pairs
- `ur`: 46 grouped entries / 50 affected pairs
- `gu`: 45 grouped entries / 49 affected pairs
- `pa`: 44 grouped entries / 48 affected pairs
- `ml`: 43 grouped entries / 46 affected pairs
- `kn`: 46 grouped entries / 50 affected pairs
- `or`: 45 grouped entries / 49 affected pairs
- `as`: 42 grouped entries / 45 affected pairs
- `sa`: 44 grouped entries / 48 affected pairs
- `es`: 66 grouped entries / 73 affected pairs
- `fr`: 74 grouped entries / 82 affected pairs
- `de`: 88 grouped entries / 95 affected pairs
- `ar`: 41 grouped entries / 44 affected pairs
- `ja`: 47 grouped entries / 51 affected pairs
- `pt`: 59 grouped entries / 64 affected pairs
- `zh`: 44 grouped entries / 48 affected pairs

## Actionable Queue By Reason

- `exact-english-fallback-needs-human-review`: 53 grouped entries / 408 affected pairs
- `missing-foundation-locale-uses-english-fallback`: 1 grouped entries / 19 affected pairs
- `missing-legacy-locale-uses-english-fallback`: 75 grouped entries / 603 affected pairs

## Native Review Audit

Structurally valid legacy/foundation promotions are tracked separately because they need native linguistic signoff but do not block catalog integrity or English-leakage QA by themselves.

- `bn`: 3290 grouped entries / 3680 affected pairs
- `hi`: 3246 grouped entries / 3680 affected pairs
- `te`: 4441 grouped entries / 4913 affected pairs
- `mr`: 4446 grouped entries / 4917 affected pairs
- `ur`: 3287 grouped entries / 3675 affected pairs
- `gu`: 4441 grouped entries / 4915 affected pairs
- `pa`: 4444 grouped entries / 4916 affected pairs
- `ml`: 4441 grouped entries / 4918 affected pairs
- `kn`: 4444 grouped entries / 4914 affected pairs
- `or`: 4445 grouped entries / 4915 affected pairs
- `as`: 4451 grouped entries / 4919 affected pairs
- `sa`: 4456 grouped entries / 4916 affected pairs
- `es`: 4424 grouped entries / 4891 affected pairs
- `fr`: 4414 grouped entries / 4882 affected pairs
- `de`: 4400 grouped entries / 4869 affected pairs
- `ar`: 3247 grouped entries / 3681 affected pairs
- `ja`: 4391 grouped entries / 4913 affected pairs
- `pt`: 4420 grouped entries / 4900 affected pairs
- `zh`: 4393 grouped entries / 4916 affected pairs

## Review Order

1. Resolve actionable high-risk English fallbacks, placeholder mismatches, glossary issues, and invalid ICU first.
2. Resolve actionable medium-risk navigation, discovery, listing, search, filters, and voice copy next.
3. Resolve low-risk actionable fallbacks last.
4. Use `nativeReviewAudit.json` for locale-by-locale native signoff of valid machine/legacy promotions.

Machine-readable actionable queue: `app/src/i18n/quality/humanReviewQueue.json`.

Machine-readable native review audit: `app/src/i18n/quality/nativeReviewAudit.json`.
