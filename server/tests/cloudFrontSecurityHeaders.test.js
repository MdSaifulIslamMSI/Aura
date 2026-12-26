const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const vm = require('vm');

const repoRoot = path.resolve(__dirname, '..', '..');
const renderScript = path.join(repoRoot, 'scripts', 'aws', 'render-cloudfront-security-config.mjs');
const contractPath = path.join(repoRoot, 'app', 'config', 'vercelRoutingContract.mjs');
const servedHeaderGate = path.join(repoRoot, 'scripts', 'smoke', 'assert-served-security-headers.mjs');

jest.setTimeout(20000);

const readCanonicalContract = () => {
    const source = [
        `import {`,
        `  FRONTEND_CONTENT_SECURITY_POLICY,`,
        `  FRONTEND_META_CONTENT_SECURITY_POLICY,`,
        `  FRONTEND_SECURITY_HEADERS,`,
        `  HOSTED_BACKEND_ORIGIN,`,
        `} from ${JSON.stringify(pathToFileURL(contractPath).href)};`,
        `process.stdout.write(JSON.stringify({`,
        `  csp: FRONTEND_CONTENT_SECURITY_POLICY,`,
        `  metaCsp: FRONTEND_META_CONTENT_SECURITY_POLICY,`,
        `  headers: FRONTEND_SECURITY_HEADERS,`,
        `  origin: HOSTED_BACKEND_ORIGIN,`,
        `}));`,
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false,
    });
    if (result.status !== 0) {
        throw new Error(`Failed to read canonical contract: ${result.stderr || result.stdout}`);
    }
    return JSON.parse(result.stdout);
};

describe('CloudFront storefront security headers', () => {
    let contract;
    let artifacts;
    let tempDir;

    beforeAll(() => {
        contract = readCanonicalContract();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudfront-security-'));
        const functionCode = path.join(tempDir, 'function.js');
        const policyConfig = path.join(tempDir, 'policy.json');
        const result = spawnSync(process.execPath, [
            renderScript,
            '--stack-prefix', 'aura',
            '--function-code', functionCode,
            '--policy-config', policyConfig,
        ], { cwd: repoRoot, encoding: 'utf8', shell: false });

        if (result.status !== 0) {
            throw new Error(`Renderer failed: ${result.stderr || result.stdout}`);
        }

        artifacts = {
            cliStdout: result.stdout,
            functionCodePath: functionCode,
            policyConfigPath: policyConfig,
            functionCode: fs.readFileSync(functionCode, 'utf8'),
            policyConfig: JSON.parse(fs.readFileSync(policyConfig, 'utf8')),
        };
    });

    afterAll(() => {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('renders the canonical CSP into a CloudFront Function instead of the capped response headers policy', () => {
        const headerCsp = contract.headers.find(({ key }) => key === 'Content-Security-Policy')?.value || '';

        expect(artifacts.functionCode).toContain('headers[\'content-security-policy\'] = { value: ');
        expect(artifacts.functionCode).toContain(JSON.stringify(contract.csp));
        expect(Buffer.byteLength(artifacts.functionCode, 'utf8')).toBeLessThanOrEqual(10 * 1024);
        expect(artifacts.policyConfig.SecurityHeadersConfig.ContentSecurityPolicy).toBeUndefined();

        expect(contract.csp).toBe(contract.headers.find(({ key }) => key === 'Content-Security-Policy').value);
        expect(contract.csp).toBe(headerCsp);
        expect(contract.csp.startsWith(contract.metaCsp)).toBe(true);
        expect(contract.csp.endsWith("; frame-ancestors 'none'")).toBe(true);
        // CloudFront ResponseHeadersPolicy caps CSP values at 1,783 characters;
        // this is why the CSP must be injected by the viewer-response function.
        expect(contract.csp.length).toBeGreaterThan(1783);
    });

    test('mirrors the canonical CloudFront-supported headers into the response headers policy', () => {
        const headers = new Map(contract.headers.map(({ key, value }) => [key, value]));
        const policy = artifacts.policyConfig;
        const security = policy.SecurityHeadersConfig;

        expect(policy.Name).toBe('aura-frontend-response-headers');
        expect(policy.Comment).toContain('aura-frontend-security-headers');
        expect(security.FrameOptions).toEqual({ Override: true, FrameOption: headers.get('X-Frame-Options') });
        expect(security.ReferrerPolicy).toEqual({
            Override: true,
            ReferrerPolicy: headers.get('Referrer-Policy'),
        });
        expect(security.ContentTypeOptions).toEqual({ Override: true });
        expect(security.StrictTransportSecurity).toEqual({
            Override: true,
            AccessControlMaxAgeSec: 31536000,
            IncludeSubdomains: true,
            Preload: false,
        });

        const custom = new Map(
            policy.CustomHeadersConfig.Items.map(({ Header, Value, Override }) => [Header, { Value, Override }])
        );
        expect(policy.CustomHeadersConfig.Quantity).toBe(custom.size);
        expect(custom.get('Cross-Origin-Opener-Policy')).toEqual({
            Value: headers.get('Cross-Origin-Opener-Policy'),
            Override: true,
        });
        expect(custom.has('Cross-Origin-Resource-Policy')).toBe(false);
        expect(custom.get('Permissions-Policy')).toEqual({
            Value: headers.get('Permissions-Policy'),
            Override: true,
        });

        expect(policy.RemoveHeadersConfig.Items.map(({ Header }) => Header).sort()).toEqual([
            'x-amz-server-side-encryption',
            'x-amz-version-id',
        ]);
    });

    test('viewer-response function keeps HTML same-site and allows cross-origin catalog image embedding', () => {
        const sandbox = {};
        vm.runInNewContext(artifacts.functionCode, sandbox);
        const run = (uri) => {
            sandbox.__event = { request: { uri }, response: { headers: {} } };
            vm.runInNewContext('handler(__event)', sandbox);
            return sandbox.__event.response.headers;
        };

        const htmlHeaders = run('/assistant');
        expect(htmlHeaders['content-security-policy']?.value).toBe(contract.csp);
        expect(htmlHeaders['cross-origin-resource-policy']?.value).toBe('same-site');

        const imageHeaders = run('/catalog/products/B09PPWVQSB.jpg');
        expect(imageHeaders['content-security-policy']?.value).toBe(contract.csp);
        expect(imageHeaders['cross-origin-resource-policy']?.value).toBe('cross-origin');

        const assetHeaders = run('/assets/index-abc.js');
        expect(assetHeaders['cross-origin-resource-policy']?.value).toBe('same-site');
    });

    test('bootstrap wires the generated policy and viewer-response CSP function into both create and update paths', () => {
        const source = fs.readFileSync(
            path.join(repoRoot, 'infra', 'aws', 'bootstrap-frontend-cloudfront.ps1'),
            'utf8'
        );

        expect(source).toContain('scripts/aws/render-cloudfront-security-config.mjs');
        expect(source).toContain('Ensure-CloudFrontResponseHeadersPolicy');
        expect(source).toContain('$securityHeadersFunctionName');
        expect(source).toContain('$responseHeadersPolicyName');
        expect(source).toContain('ResponseHeadersPolicyId = $responseHeadersPolicyId');
        expect(source).toContain('$distributionConfig.DefaultCacheBehavior.ResponseHeadersPolicyId = $responseHeadersPolicyId');
        expect(source.match(/EventType = "viewer-response"/g)?.length || 0).toBe(2);
        expect(source.match(/FunctionARN = \$securityHeadersFunctionArn/g)?.length || 0).toBe(2);
        expect(source).not.toContain('67f7725c-6f97-4210-82d7-5512b31e9d03');
    });

    test('CLI writes valid artifacts without a BOM', () => {
        expect(artifacts.cliStdout).toContain('aura-frontend-security-headers');
        expect(artifacts.functionCode.startsWith('function handler(event)')).toBe(true);
        expect(artifacts.functionCode).toContain(JSON.stringify(contract.csp));
        expect(artifacts.functionCode).toContain('/catalog/');
        expect(artifacts.functionCode).toContain("'cross-origin'");
        expect(artifacts.policyConfig.Name).toBe('aura-frontend-response-headers');
        expect(artifacts.policyConfig.SecurityHeadersConfig.StrictTransportSecurity.AccessControlMaxAgeSec).toBe(31536000);
        expect(artifacts.policyConfigPath).toBeTruthy();
    });
});

describe('served CSP header gate', () => {
    const contract = readCanonicalContract();

    const runGate = (handler) => new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            const child = spawn(process.execPath, [servedHeaderGate], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    LANE_URLS: `fixture=http://127.0.0.1:${port}/`,
                    EXPECTED_BACKEND_ORIGIN: new URL(contract.origin).origin,
                    HEADER_CHECK_ATTEMPTS: '1',
                    HEADER_CHECK_DELAY_MS: '10',
                },
                shell: false,
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk) => { stdout += chunk; });
            child.stderr.on('data', (chunk) => { stderr += chunk; });
            child.on('error', (error) => {
                server.close(() => reject(error));
            });
            child.on('close', (status) => {
                server.close(() => resolve({ status, stdout, stderr }));
            });
        });
    });

    test('fails when the production lane omits the CSP header', async () => {
        const result = await runGate((request, response) => {
            response.writeHead(200, {
                'content-type': 'text/html',
                'x-frame-options': 'DENY',
            });
            response.end('<!doctype html><html></html>');
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('did not serve a Content-Security-Policy header');
    });

    test('fails when the served CSP omits frame-ancestors', async () => {
        const result = await runGate((request, response) => {
            response.writeHead(200, {
                'content-type': 'text/html',
                'content-security-policy': contract.metaCsp,
            });
            response.end('<!doctype html><html></html>');
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("without frame-ancestors 'none'");
    });

    test('passes when the lane serves the canonical CSP with the current origin', async () => {
        const result = await runGate((request, response) => {
            response.writeHead(200, {
                'content-type': 'text/html',
                'content-security-policy': contract.csp,
            });
            response.end('<!doctype html><html></html>');
        });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('All lanes serve');
    });
});
