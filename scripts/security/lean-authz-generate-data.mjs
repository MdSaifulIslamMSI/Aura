#!/usr/bin/env bun
// Generates the Lean data modules from the live server authorization modules.
// This keeps the machine-checked policy-data invariants bound to the exact
// policy table, role-permission map, and privileged-approval list the server
// evaluates at runtime. Run after changing those server modules.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const leanDir = path.join(root, 'verification', 'lean', 'AuraAuthz');

const policyModule = require(path.join(root, 'server', 'config', 'authorizationPolicy.js'));
const authorizationService = require(path.join(root, 'server', 'services', 'auth', 'authorizationService.js'));
const privilegedAccess = require(path.join(root, 'server', 'config', 'privilegedAccessPolicy.js'));

const leanString = (value) => JSON.stringify(String(value ?? ''));
const leanStringList = (values) => `[${values.map(leanString).join(', ')}]`;

const staticData = `-- GENERATED FILE. Do not edit by hand.
-- Source: server/services/auth/authorizationService.js (ROLE_PERMISSIONS)
--         server/config/privilegedAccessPolicy.js (PRIVILEGED_ACCESS_POLICY.approvalRequiredFor)
-- Regenerate with: bun scripts/security/lean-authz-generate-data.mjs
namespace AuraAuthz.StaticData

def rolePermissions : List (String × List String) := [
${Object.entries(authorizationService.ROLE_PERMISSIONS)
        .map(([role, permissions]) => `  (${leanString(role)}, ${leanStringList(permissions)})`)
        .join(',\n')}
]

def approvalRequiredFor : List String := ${leanStringList(privilegedAccess.PRIVILEGED_ACCESS_POLICY.approvalRequiredFor)}

end AuraAuthz.StaticData
`;

const escapeMiddleware = (entry) => leanStringList(Array.isArray(entry.middleware) ? entry.middleware : []);

const policyData = `-- GENERATED FILE. Do not edit by hand.
-- Source: server/config/authorizationPolicy.js (AUTHORIZATION_POLICY, in order)
-- Regenerate with: bun scripts/security/lean-authz-generate-data.mjs
import AuraAuthz.Basic

namespace AuraAuthz.PolicyData

def entries : List Policy := [
${policyModule.AUTHORIZATION_POLICY.map((entry) => `  { method := ${leanString(entry.method)}, path := ${leanString(entry.path)}, permission := ${leanString(entry.permission)}, role := ${leanString(entry.role)}, assurance := ${leanString(entry.assurance)}, middleware := ${escapeMiddleware(entry)} }`).join(',\n')}
]

end AuraAuthz.PolicyData
`;

const outputs = new Map([
    [path.join(leanDir, 'StaticData.lean'), staticData],
    [path.join(leanDir, 'PolicyData.lean'), policyData],
]);

const check = process.argv.includes('--check');
mkdirSync(leanDir, { recursive: true });
let drifted = false;
for (const [file, content] of outputs) {
    let current = null;
    try {
        current = readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    if (current === content) continue;
    if (check) {
        drifted = true;
        console.error(`drift: ${path.relative(root, file)}`);
    } else {
        writeFileSync(file, content, 'utf8');
        console.log(`wrote ${path.relative(root, file)}`);
    }
}

if (check && drifted) {
    console.error('Generated Lean policy data is stale. Run: bun scripts/security/lean-authz-generate-data.mjs');
    process.exit(1);
}

console.log(`policy entries: ${policyModule.AUTHORIZATION_POLICY.length}; role maps: ${Object.keys(authorizationService.ROLE_PERMISSIONS).length}; approval-gated permissions: ${privilegedAccess.PRIVILEGED_ACCESS_POLICY.approvalRequiredFor.length}`);
