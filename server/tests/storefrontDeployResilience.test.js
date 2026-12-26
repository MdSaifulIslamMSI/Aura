const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const repoRoot = path.join(__dirname, '..', '..');
const readRepoFile = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

const WORKFLOWS = [
    '.github/workflows/deploy-frontend-aws.yml',
    '.github/workflows/deploy-netlify.yml',
];

const stepsOf = (workflow) => {
    const parsed = yaml.load(readRepoFile(workflow));
    const steps = [];
    for (const [jobName, job] of Object.entries(parsed.jobs || {})) {
        for (const step of job.steps || []) {
            steps.push({ jobName, name: step.name || '', step });
        }
    }
    return steps;
};

/**
 * The storefront production deploy must not be blocked by an optional
 * third-party artifact upload, and must still be blocked when unminified
 * source would reach the public origin.
 *
 * The Sentry release/sourcemap upload is telemetry. Sentry's release API
 * rate-limits (HTTP 429), and a rate limit on a third-party API must not fail
 * the production storefront deploy - the workflow's own comment already
 * declares that this step "never blocks deploys". The sourcemap prune that
 * follows is the security-relevant half: it is what guarantees no unminified
 * source is published to the origin, so it must stay hard-failing.
 */
describe('storefront deploy resilience', () => {
    for (const workflow of WORKFLOWS) {
        test(`${workflow} keeps the Sentry upload from blocking the deploy`, () => {
            const sentrySteps = stepsOf(workflow).filter((s) => s.name === 'Publish Sentry release and sourcemaps');
            expect(sentrySteps.length).toBe(1);
            const [{ step }] = sentrySteps;
            expect(step['continue-on-error']).toBe(true);
            // The upload itself still guards on the token in the shell.
            expect(String(step.run)).toContain('SENTRY_AUTH_TOKEN');
        });

        test(`${workflow} cannot publish to production Sentry from a pull request`, () => {
            const parsed = yaml.load(readRepoFile(workflow));
            const triggers = parsed.on || parsed[true] || {};
            const reachableFromPullRequest = Object.prototype.hasOwnProperty.call(triggers, 'pull_request');
            const sentrySteps = stepsOf(workflow).filter((s) => s.name === 'Publish Sentry release and sourcemaps');
            const [{ step }] = sentrySteps;

            if (reachableFromPullRequest) {
                // A pull request must not publish a release to the production
                // Sentry project with the production release token.
                expect(String(step.if)).toContain("github.event_name != 'pull_request'");
                // The secrets context stays out of the condition.
                expect(String(step.if)).not.toContain('secrets.');
            } else {
                // Not pull-request reachable, so the guard is not required -
                // but the step must still never run unguarded if that changes.
                expect(step.if === undefined || String(step.if).includes("github.event_name != 'pull_request'")).toBe(true);
            }
        });

        test(`${workflow} keeps the sourcemap prune hard-failing`, () => {
            const pruneSteps = stepsOf(workflow).filter((s) => s.name === 'Strip sourcemaps from the deploy payload');
            expect(pruneSteps.length).toBe(1);
            const [{ step }] = pruneSteps;
            // No continue-on-error: a leftover .map must fail the deploy.
            expect(step['continue-on-error']).toBeUndefined();
            expect(String(step.run)).toContain('sourcemaps still present after prune');
        });

        test(`${workflow} is valid YAML with no duplicate step keys`, () => {
            const parsed = yaml.load(readRepoFile(workflow));
            expect(parsed).toBeTruthy();
            expect(Object.keys(parsed.jobs || {}).length).toBeGreaterThan(0);
        });
    }
});

describe('production storefront rollback belongs to the AWS lane', () => {
    const PREVIEW = '.github/workflows/deploy-netlify.yml';
    const AWS = '.github/workflows/deploy-frontend-aws.yml';

    test('preview workflow exposes no production target or rollback escape hatch', () => {
        const parsed = yaml.load(readRepoFile(PREVIEW));
        const triggers = parsed.on || parsed[true];
        expect(triggers.workflow_call).toBeUndefined();
        expect(triggers.workflow_dispatch?.inputs).toBeUndefined();
        const jobNames = Object.keys(parsed.jobs || {});
        expect(jobNames).not.toContain('deploy-production');
        expect(jobNames).not.toContain('deploy-aws-production');
        expect(jobNames).not.toContain('verify-production-coherence');
        expect(jobNames.some((name) => name.startsWith('rollback-'))).toBe(false);
    });

    test('AWS deploy captures a fail-closed snapshot before mutating S3', () => {
        const parsed = yaml.load(readRepoFile(AWS));
        const steps = parsed.jobs['deploy-production'].steps;
        const snapshotIndex = steps.findIndex((s) => s.name === 'Snapshot current AWS frontend for rollback');
        const publishIndex = steps.findIndex((s) => s.name === 'Publish frontend to S3 origin bucket');
        expect(snapshotIndex).toBeGreaterThan(-1);
        expect(publishIndex).toBeGreaterThan(snapshotIndex);
        const snapshot = String(steps[snapshotIndex].run);
        expect(snapshot).toContain('cleanup_partial_snapshot()');
        expect(snapshot).toContain('_aura-rollback/${GITHUB_SHA}');
        expect(snapshot).toContain('.aura-rollback-manifest.json');
        expect(snapshot).toContain('--exclude "catalog/*"');
        const publish = String(steps[publishIndex].run);
        expect(publish).toContain('--exclude "catalog/*"');
        expect(parsed.jobs['deploy-production'].outputs.rollback_ref).toBe('${{ github.sha }}');
    });

    test('reusable workflow exposes the outputs the production command center reads', () => {
        const parsed = yaml.load(readRepoFile(AWS));
        const call = parsed.on.workflow_call;
        // Without these, needs.deploy-frontend-aws.outputs.* is empty at runtime
        // and actionlint rejects the caller expressions.
        expect(call.outputs.site_url.value).toBe('${{ jobs.deploy-production.outputs.site_url }}');
        expect(call.outputs.rollback_ref.value).toBe('${{ jobs.deploy-production.outputs.rollback_ref }}');
    });
});
