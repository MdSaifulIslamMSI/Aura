#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    FRONTEND_CONTENT_SECURITY_POLICY,
    FRONTEND_META_CONTENT_SECURITY_POLICY,
    FRONTEND_SECURITY_HEADERS,
    HOSTED_BACKEND_ORIGIN,
} from '../../app/config/vercelRoutingContract.mjs';

// CloudFront ResponseHeadersPolicy rejects Content-Security-Policy values over
// 1,783 characters. The canonical policy is intentionally longer than that
// because it enumerates the exact desktop-auth loopback ports, so the CSP is
// injected by a viewer-response CloudFront Function instead. The response
// headers policy carries the headers CloudFront models natively.
export const CLOUDFRONT_RESPONSE_HEADERS_POLICY_MAX_CSP_LENGTH = 1783;
export const CLOUDFRONT_FUNCTION_MAX_BYTES = 10 * 1024;
export const CLOUDFRONT_CROSS_ORIGIN_ASSET_PREFIXES = Object.freeze(['/catalog/']);
export const CLOUDFRONT_REMOVED_ORIGIN_HEADERS = Object.freeze([
    'x-amz-server-side-encryption',
    'x-amz-version-id',
]);

const SUPPORTED_SECURITY_HEADERS = new Set([
    'Strict-Transport-Security',
    'Content-Security-Policy',
    'X-Frame-Options',
    'X-Content-Type-Options',
    'Referrer-Policy',
    'Cross-Origin-Opener-Policy',
    'Cross-Origin-Resource-Policy',
    'Permissions-Policy',
]);

const SUPPORTED_REFERRER_POLICIES = new Set([
    'no-referrer',
    'no-referrer-when-downgrade',
    'origin',
    'origin-when-cross-origin',
    'same-origin',
    'strict-origin',
    'strict-origin-when-cross-origin',
    'unsafe-url',
]);

const SUPPORTED_FRAME_OPTIONS = new Set(['DENY', 'SAMEORIGIN']);

const assertStackPrefix = (value) => {
    const prefix = String(value || '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,30}$/.test(prefix)) {
        throw new Error(`Invalid CloudFront stack prefix "${value}".`);
    }
    return prefix;
};

const parseHsts = (value) => {
    const source = String(value || '');
    const maxAgeMatch = source.match(/(?:^|;)\s*max-age=(\d+)/i);
    if (!maxAgeMatch) {
        throw new Error(`Strict-Transport-Security must include max-age; received "${source}".`);
    }
    return {
        Override: true,
        AccessControlMaxAgeSec: Number(maxAgeMatch[1]),
        IncludeSubdomains: /(?:^|;)\s*includeSubDomains\b/i.test(source),
        Preload: /(?:^|;)\s*preload\b/i.test(source),
    };
};

export const buildCloudFrontSecurityArtifacts = ({
    stackPrefix = 'aura',
    headers = FRONTEND_SECURITY_HEADERS,
    contentSecurityPolicy = FRONTEND_CONTENT_SECURITY_POLICY,
} = {}) => {
    const prefix = assertStackPrefix(stackPrefix);
    const functionName = `${prefix}-frontend-security-headers`;
    const policyName = `${prefix}-frontend-response-headers`;
    const headerMap = new Map(
        (Array.isArray(headers) ? headers : [])
            .map(({ key, value }) => [String(key || '').trim(), String(value || '').trim()])
    );

    if (headerMap.size === 0) {
        throw new Error('Canonical frontend security headers are empty.');
    }

    for (const headerName of headerMap.keys()) {
        if (!SUPPORTED_SECURITY_HEADERS.has(headerName)) {
            throw new Error(
                `Canonical header "${headerName}" is not mapped into the CloudFront security configuration. `
                + 'Add it to scripts/aws/render-cloudfront-security-config.mjs before changing the contract.'
            );
        }
    }

    const cspFromHeaders = headerMap.get('Content-Security-Policy');
    const csp = String(cspFromHeaders || contentSecurityPolicy || '').trim();
    if (!csp) {
        throw new Error('Canonical Content-Security-Policy is missing.');
    }
    if (cspFromHeaders && String(contentSecurityPolicy || '').trim() && cspFromHeaders !== String(contentSecurityPolicy).trim()) {
        throw new Error('CloudFront CSP input disagrees with the CSP in FRONTEND_SECURITY_HEADERS.');
    }
    if (!csp.includes("frame-ancestors 'none'")) {
        throw new Error('Canonical Content-Security-Policy must include frame-ancestors \'none\'.');
    }

    const hsts = headerMap.get('Strict-Transport-Security');
    if (!hsts) {
        throw new Error('Canonical Strict-Transport-Security header is missing.');
    }

    const frameOptions = headerMap.get('X-Frame-Options');
    if (!SUPPORTED_FRAME_OPTIONS.has(frameOptions)) {
        throw new Error(`Unsupported X-Frame-Options value "${frameOptions}".`);
    }

    const referrerPolicy = headerMap.get('Referrer-Policy');
    if (!SUPPORTED_REFERRER_POLICIES.has(referrerPolicy)) {
        throw new Error(`Unsupported Referrer-Policy value "${referrerPolicy}".`);
    }

    if (headerMap.get('X-Content-Type-Options') !== 'nosniff') {
        throw new Error('Canonical X-Content-Type-Options must be nosniff.');
    }

    const resourcePolicy = headerMap.get('Cross-Origin-Resource-Policy');
    if (!resourcePolicy) {
        throw new Error('Canonical Cross-Origin-Resource-Policy header is missing.');
    }

    // Cross-Origin-Resource-Policy is path-aware: catalog images are embedded
    // by preview/legacy storefront hosts, while HTML and API responses stay
    // same-site. The viewer-response function injects it so the static response
    // headers policy cannot override the per-path value.
    const customHeaderNames = [
        'Cross-Origin-Opener-Policy',
        'Permissions-Policy',
    ];
    const customHeaders = customHeaderNames
        .filter((headerName) => headerMap.has(headerName))
        .map((headerName) => ({
            Header: headerName,
            Value: headerMap.get(headerName),
            Override: true,
        }));

    const policyConfig = {
        Comment: `Aura storefront security headers (CSP is injected by the ${functionName} CloudFront Function)`,
        Name: policyName,
        SecurityHeadersConfig: {
            FrameOptions: {
                Override: true,
                FrameOption: frameOptions,
            },
            ReferrerPolicy: {
                Override: true,
                ReferrerPolicy: referrerPolicy,
            },
            ContentTypeOptions: {
                Override: true,
            },
            StrictTransportSecurity: parseHsts(hsts),
        },
        CustomHeadersConfig: {
            Quantity: customHeaders.length,
            Items: customHeaders,
        },
        RemoveHeadersConfig: {
            Quantity: CLOUDFRONT_REMOVED_ORIGIN_HEADERS.length,
            Items: CLOUDFRONT_REMOVED_ORIGIN_HEADERS.map((Header) => ({ Header })),
        },
    };

    const functionCode = `function handler(event) {
    var response = event.response;
    var headers = response.headers;
    var uri = (event.request && event.request.uri) || '';
    var crossOriginAsset = false;
    var assetPrefixes = ${JSON.stringify(CLOUDFRONT_CROSS_ORIGIN_ASSET_PREFIXES)};
    for (var i = 0; i < assetPrefixes.length; i++) {
        if (uri.indexOf(assetPrefixes[i]) === 0) {
            crossOriginAsset = true;
            break;
        }
    }
    headers['content-security-policy'] = { value: ${JSON.stringify(csp)} };
    headers['cross-origin-resource-policy'] = {
        value: crossOriginAsset ? 'cross-origin' : ${JSON.stringify(resourcePolicy)}
    };
    return response;
}
`;
    if (Buffer.byteLength(functionCode, 'utf8') > CLOUDFRONT_FUNCTION_MAX_BYTES) {
        throw new Error(
            `Generated CloudFront security function is ${Buffer.byteLength(functionCode, 'utf8')} bytes; `
            + `the CloudFront Functions quota is ${CLOUDFRONT_FUNCTION_MAX_BYTES} bytes.`
        );
    }

    return {
        functionName,
        policyName,
        contentSecurityPolicy: csp,
        functionCode,
        policyConfig,
    };
};

const parseArgs = (argv) => {
    const options = {
        stackPrefix: 'aura',
        functionCodePath: '',
        policyConfigPath: '',
    };

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--help' || arg === '-h') {
            options.help = true;
            continue;
        }
        const next = argv[index + 1];
        if (arg === '--stack-prefix' && next) {
            options.stackPrefix = next;
            index += 1;
        } else if (arg === '--function-code' && next) {
            options.functionCodePath = next;
            index += 1;
        } else if (arg === '--policy-config' && next) {
            options.policyConfigPath = next;
            index += 1;
        } else {
            throw new Error(`Unknown argument "${arg}".`);
        }
    }

    return options;
};

const writeOutput = (filePath, content) => {
    const absolutePath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content, 'utf8');
    return absolutePath;
};

const main = () => {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        console.log(
            'Usage: node scripts/aws/render-cloudfront-security-config.mjs '
            + '[--stack-prefix aura] --function-code <file> --policy-config <file>'
        );
        return;
    }
    if (!options.functionCodePath || !options.policyConfigPath) {
        throw new Error('Both --function-code and --policy-config are required.');
    }

    const artifacts = buildCloudFrontSecurityArtifacts({ stackPrefix: options.stackPrefix });
    const functionPath = writeOutput(options.functionCodePath, artifacts.functionCode);
    const policyPath = writeOutput(options.policyConfigPath, `${JSON.stringify(artifacts.policyConfig, null, 2)}\n`);
    console.log(
        `[cloudfront-security] ${artifacts.functionName}: CSP ${artifacts.contentSecurityPolicy.length} chars, `
        + `function ${Buffer.byteLength(artifacts.functionCode, 'utf8')} bytes; `
        + `policy ${artifacts.policyName} -> ${path.relative(process.cwd(), functionPath)}, ${path.relative(process.cwd(), policyPath)}`
    );
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        main();
    } catch (error) {
        console.error(`[cloudfront-security] ${error.message}`);
        process.exitCode = 1;
    }
}

export const __testable = {
    FRONTEND_CONTENT_SECURITY_POLICY,
    FRONTEND_META_CONTENT_SECURITY_POLICY,
    HOSTED_BACKEND_ORIGIN,
};
