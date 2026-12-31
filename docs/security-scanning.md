# Security Scanning

## Local commands

```sh
bun run quality:secrets
bun run quality:deps
bun run quality:semgrep
bun run quality:trivy
bun run quality:osv
bun run quality:dockerfile
bun run quality:shell
bun run quality:actions
bun run quality:sonar
bun run quality:all
```

Docker-backed commands skip locally with an explicit message when Docker Desktop is not running. CI sets required mode, so missing tooling fails instead of skipping.

## Tool responsibilities

| Tool | Responsibility |
|---|---|
| SonarQube | Quality dashboard, complexity, duplication, hotspots, coverage, gate |
| Semgrep | Repository-specific and OWASP-style source guardrails |
| CodeQL | Deep semantic JavaScript and TypeScript analysis |
| Trivy | Filesystem, dependency, secret, misconfiguration, and image scanning |
| OSV-Scanner | Lockfile vulnerability scan |
| Gitleaks | Secret leak blocker |
| ESLint | JavaScript, JSX, TypeScript, and TSX blocker rules |
| Knip | Dead-code and dependency cleanup report |
| actionlint | Workflow syntax and expression validation |
| Hadolint | Dockerfile lint |
| ShellCheck | Shell safety lint |

## GitHub Code scanning ingestion

- CodeQL runs the `security-and-quality` suite for JavaScript, TypeScript, and GitHub Actions.
- Gitleaks, Semgrep, Trivy filesystem, Trivy image, and Checkov reports are uploaded as separate SARIF categories.
- Dependency Review blocks newly introduced dependencies at high or critical severity.
- Dependabot checks the Bun workspaces through the bun ecosystem, GitHub Actions, and Docker inputs weekly.

Run `bun run security:sarif-contract` after changing scanner wrappers or security workflows. It verifies that every SARIF producer still has a matching GitHub upload path.

## Existing workflows

- `.github/workflows/security-gates.yml`: Gitleaks, Semgrep, Trivy (filesystem and image), IaC scanners, SBOM, ZAP, security tests, dependency review.
- `.github/workflows/quality.yml`: lint, tests, coverage, OSV, hygiene, optional Sonar gate.
- `.github/workflows/codeql.yml`: semantic code scanning.

Reports are generated under ignored `reports/` or `security-reports/` folders and uploaded by CI where useful.
