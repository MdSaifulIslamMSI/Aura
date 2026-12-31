# Main Review Checklist

- [ ] Is staging full-stack, not frontend-only?
- [ ] Did staging point to the current EC2 host?
- [ ] Did health say `env=staging`?
- [ ] Did staging avoid the production SSM prefix?
- [ ] Did cost guard pass?
- [ ] Did rollback proof pass?
- [ ] Did artifact SHA verification pass?
- [ ] Did frontend service worker/cache avoid stale broken code?
- [ ] Did production mutation gate stay closed until merge?
- [ ] Did all CI checks pass?
- [ ] Did PR diff avoid secrets?
- [ ] Did IAM permissions stay least-privilege?
- [ ] Did no paid AWS resource get created?

## Commands

```sh
bun run staging:state:refresh
bun run smoke:staging
bun run smoke:staging:frontend
bun run smoke:env-contract
bun run aws:cost-guard
bun run aws:observability:guard
bun run release:rollback-ready
bun run security:secrets
bun run test
git status --short
git diff --stat
git diff --check
```
