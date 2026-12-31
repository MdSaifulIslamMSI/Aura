# Kaggle GPU i18n AST-Repair Pipeline

All heavy neural machine translation (`NLLB-200`) for Aura's 19-locale ICU repair runs remotely inside **Kaggle Cloud GPUs** (zero local CPU/GPU load).

## Prerequisites

1. Install Kaggle CLI (`pip install kaggle`) and place your Kaggle API token in `~/.kaggle/kaggle.json` (never inside the repository).
2. Ensure the private datasets (`<owner>/aura-i18n-repair-tasks` and optional `<owner>/aura-nllb-ct2-offline`) exist on your Kaggle account.

## End-to-End Commands

```sh
# 1. Verify Kaggle CLI & owner config
bun run i18n:kaggle:doctor

# 2. Extract AST-masked NLLB segments, push private dataset + GPU kernel, wait, pull & apply
bun run i18n:kaggle:run

# Or step-by-step:
bun run i18n:kaggle:extract
bun run i18n:kaggle:push
bun run i18n:kaggle:status
bun run i18n:kaggle:apply

# 3. Regenerate unified runtime catalogs & verify all QA gates
bun run i18n:stable-catalogs
bun run --cwd app i18n:check
```
