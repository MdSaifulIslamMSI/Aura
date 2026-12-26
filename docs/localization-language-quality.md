# Localization Language Quality

This report is the per-language quality gate for the reviewed ICU catalog system. It certifies mechanical translation safety and keeps native-language signoff visible instead of hiding it behind a single coverage percentage.

## Gate Rules

- Every required locale must contain every required ICU message.
- ICU syntax and source/translation placeholder structure must match.
- Unsafe HTML-like content, mojibake, corrupted brand terms, and forbidden transliterations are blocking.
- Exact English fallback is blocking unless the locale/message pair is explicitly tracked in the actionable queue or native-review audit.
- Native-script locales must keep confirmed translated non-fallback text above the native-letter floor; text still in actionable/native review is reported but not hidden as certified.

## Summary

- Required locales: 21
- Source ICU message keys: 4965
- Stable UI scanner candidates: 398
- Uncovered stable UI scanner candidates: 0
- Blocking mechanical quality rows: 0
- Final native-quality rows not ready: 19
- Actionable review pairs tracked: 1030
- Native signoff pairs tracked: 88349

## Per-Language Status

| Locale | Mechanical gate | Final quality | Native status | Required messages | Exact English fallbacks | Untracked fallbacks | Actionable review pairs | Native audit pairs | Native letters, translated non-fallback text | Native letters, confirmed text |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| en | PASS | SOURCE | source | 4965 | 0 | 0 | 0 | 0 | n/a | n/a |
| bn | PASS | NOT_FINAL | translation-repair-required | 4965 | 30 | 0 | 45 | 3681 | 97.5% (4920/4920) | 96.5% (1239/1239) |
| hi | PASS | NOT_FINAL | translation-repair-required | 4965 | 30 | 0 | 45 | 3681 | 97.4% (4920/4920) | 95.8% (1239/1239) |
| te | PASS | NOT_FINAL | translation-repair-required | 4965 | 36 | 0 | 51 | 4914 | 97.2% (4914/4914) | n/a (0 messages) |
| mr | PASS | NOT_FINAL | translation-repair-required | 4965 | 32 | 0 | 47 | 4918 | 97.5% (4918/4918) | n/a (0 messages) |
| ur | PASS | NOT_FINAL | translation-repair-required | 4965 | 35 | 0 | 50 | 3676 | 98.1% (4915/4915) | 97.4% (1239/1239) |
| gu | PASS | NOT_FINAL | translation-repair-required | 4965 | 34 | 0 | 49 | 4916 | 97.3% (4916/4916) | n/a (0 messages) |
| pa | PASS | NOT_FINAL | translation-repair-required | 4965 | 33 | 0 | 48 | 4917 | 97.3% (4917/4917) | n/a (0 messages) |
| ml | PASS | NOT_FINAL | translation-repair-required | 4965 | 31 | 0 | 46 | 4919 | 98.0% (4919/4919) | n/a (0 messages) |
| kn | PASS | NOT_FINAL | translation-repair-required | 4965 | 35 | 0 | 50 | 4915 | 97.5% (4915/4915) | n/a (0 messages) |
| or | PASS | NOT_FINAL | translation-repair-required | 4965 | 34 | 0 | 49 | 4916 | 96.3% (4915/4916) | n/a (0 messages) |
| as | PASS | NOT_FINAL | translation-repair-required | 4965 | 30 | 0 | 45 | 4920 | 97.3% (4919/4920) | n/a (0 messages) |
| sa | PASS | NOT_FINAL | translation-repair-required | 4965 | 33 | 0 | 48 | 4917 | 96.8% (4915/4917) | n/a (0 messages) |
| es | PASS | NOT_FINAL | translation-repair-required | 4965 | 69 | 0 | 73 | 4892 | n/a | n/a |
| fr | PASS | NOT_FINAL | translation-repair-required | 4965 | 80 | 0 | 82 | 4883 | n/a | n/a |
| de | PASS | NOT_FINAL | translation-repair-required | 4965 | 99 | 0 | 95 | 4870 | n/a | n/a |
| ar | PASS | NOT_FINAL | translation-repair-required | 4965 | 29 | 0 | 44 | 3682 | 97.8% (4918/4921) | 96.9% (1239/1239) |
| ja | PASS | NOT_FINAL | translation-repair-required | 4965 | 36 | 0 | 51 | 4914 | 93.0% (4913/4914) | n/a (0 messages) |
| pt | PASS | NOT_FINAL | translation-repair-required | 4965 | 61 | 0 | 64 | 4901 | n/a | n/a |
| zh | PASS | NOT_FINAL | translation-repair-required | 4965 | 33 | 0 | 48 | 4917 | 94.4% (4917/4917) | n/a (0 messages) |
| en-XA | PASS | PSEUDO_LOCALE | pseudo-locale | 4965 | 0 | 0 | 0 | 0 | n/a | n/a |

## Interpretation

- `PASS` means the locale is mechanically safe: complete catalog, valid ICU, matching placeholders, no unsafe content, no mojibake, and no hidden English fallback.
- `FINAL_READY` means the locale has no exact English fallback, no actionable repair queue, and no native audit signoff debt.
- `NOT_FINAL` means the locale is safe to ship mechanically but is not native-quality complete.
- `translation-repair-required` means the locale still has explicit English fallback debt in `humanReviewQueue.json`.
- `native-signoff-required` means promoted legacy/foundation translations are structurally safe but still need native linguistic signoff.
- `n/a (0 messages)` in the confirmed-text column means that no non-fallback messages have graduated out of the actionable/native-audit queues for that native-script locale yet; it is a zero-denominator signoff status, not missing key coverage.
- Run `npm run i18n:language-quality -- --final` when final native-quality release certification must block on all remaining repair/signoff debt.
- This is stronger than the legacy market-pack quality audit because it covers the full reviewed ICU catalog surface, not only the 599-key legacy pack.

Machine-readable report: `artifacts/i18n/language-quality-report.json`.
