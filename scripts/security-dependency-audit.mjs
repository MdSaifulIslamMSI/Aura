import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const repoRoot = process.cwd();
const reportsDir = path.join(repoRoot, 'security-reports');
mkdirSync(reportsDir, { recursive: true });
const severityOrder = ['low', 'moderate', 'high', 'critical'];
const onlyArg = process.argv.find((entry) => entry.startsWith('--only='));
const onlyWorkspace = String(onlyArg || '').slice('--only='.length).trim();
const auditLevelArg = process.argv.find((entry) => entry.startsWith('--audit-level=')) || '--audit-level=high';
const auditLevel = String(auditLevelArg).slice('--audit-level='.length).trim().toLowerCase();
const omitArg = process.argv.find((entry) => entry.startsWith('--omit='));

if (!severityOrder.includes(auditLevel)) {
  throw new Error(`Unsupported bun audit level: ${auditLevel || '(missing)'}`);
}

if (String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production') {
  throw new Error('Refusing to run dependency audit with NODE_ENV=production');
}

const availableWorkspaces = [
  { name: 'root', cwd: repoRoot },
  { name: 'app', cwd: path.join(repoRoot, 'app') },
  { name: 'server', cwd: path.join(repoRoot, 'server') },
].filter((workspace) => existsSync(path.join(workspace.cwd, 'package.json')));
const workspaces = availableWorkspaces.filter(
  (workspace) => !onlyWorkspace || workspace.name === onlyWorkspace
);

if (workspaces.length === 0) {
  throw new Error(`Unknown or unavailable Bun workspace: ${onlyWorkspace || '(none)'}`);
}

const exceptionPath = path.join(repoRoot, 'security-audit-exceptions.json');
const exceptions = existsSync(exceptionPath)
  ? JSON.parse(readFileSync(exceptionPath, 'utf8')).exceptions || []
  : [];

const extractAdvisoryIds = (value) => [
  ...new Set(String(JSON.stringify(value) || '').match(/GHSA-[a-z0-9-]+/gi) || []),
].map((id) => id.toUpperCase());

const resolveAdvisoryIds = (advisory) => extractAdvisoryIds([
  advisory?.advisoryId,
  advisory?.advisoryIds,
  advisory?.url,
  advisory?.references,
]);

const isExcepted = ({ workspace, name, severity, ...advisory }) => exceptions.some((exception) => {
  if (exception.workspace && exception.workspace !== workspace) return false;
  if (exception.name && exception.name !== name) return false;
  if (exception.severity && String(exception.severity).toLowerCase() !== String(severity).toLowerCase()) return false;
  if (!exception.reason) return false;
  if (!exception.expires) return false;
  const expiration = new Date(exception.expires).getTime();
  if (!Number.isFinite(expiration) || expiration < Date.now()) return false;
  if (!Array.isArray(exception.advisoryIds) || exception.advisoryIds.length === 0) return false;

  const allowedIds = exception.advisoryIds.map((id) => String(id).toUpperCase());
  const observedIds = resolveAdvisoryIds({ workspace, name, severity, ...advisory });
  if (observedIds.length === 0 || observedIds.some((id) => !allowedIds.includes(id))) return false;
  return true;
});

const resolveBunInvocation = () => {
  if (process.versions?.bun) {
    return { command: process.execPath, argsPrefix: [] };
  }
  return {
    command: process.platform === 'win32' ? 'bun.exe' : 'bun',
    argsPrefix: [],
  };
};

const bunInvocation = resolveBunInvocation();
const bunAuditArgs = [
  ...bunInvocation.argsPrefix,
  'audit',
  '--json',
  auditLevelArg,
  ...(omitArg ? [omitArg] : []),
];

const runAudit = ({ name, cwd }) => {
  const result = spawnSync(bunInvocation.command, bunAuditArgs, {
    cwd,
    encoding: 'utf8',
    shell: false,
  });

  let parsed = {};
  let parseError = false;
  try {
    parsed = JSON.parse(result.stdout || '{}');
  } catch {
    parsed = {
      parseError: true,
      stdout: result.stdout,
      stderr: result.stderr,
    };
    parseError = true;
  }

  const vulnerabilities = [];
  if (!parseError && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [packageName, advisories] of Object.entries(parsed)) {
      if (!Array.isArray(advisories)) {
        parseError = true;
        break;
      }
      for (const advisory of advisories) {
        const severity = String(advisory?.severity || 'unknown').toLowerCase();
        if (severityOrder.indexOf(severity) < severityOrder.indexOf(auditLevel)) continue;
        const advisoryIds = resolveAdvisoryIds(advisory);
        vulnerabilities.push({
          workspace: name,
          name: packageName,
          severity,
          advisoryId: advisoryIds[0] || (advisory?.id ? String(advisory.id) : ''),
          advisoryIds,
          title: advisory?.title || '',
          url: advisory?.url || '',
          vulnerableVersions: advisory?.vulnerable_versions || '',
          via: advisory?.title ? [advisory.title] : [],
          fixAvailable: false,
          range: advisory?.vulnerable_versions || '',
          nodes: [],
        });
      }
    }
  } else if (!parseError) {
    parseError = true;
  }

  if (parseError) {
    parsed = {
      ...(typeof parsed === 'object' && parsed ? parsed : {}),
      parseError: true,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  const counts = Object.fromEntries(severityOrder.map((severity) => [severity, 0]));
  if (!parseError) {
    for (const advisories of Object.values(parsed)) {
      if (!Array.isArray(advisories)) continue;
      for (const advisory of advisories) {
        const severity = String(advisory?.severity || 'unknown').toLowerCase();
        if (severity in counts) counts[severity] += 1;
      }
    }
  }

  return {
    workspace: name,
    cwd,
    exitCode: result.status,
    error: result.error?.message || '',
    metadata: parseError ? {} : { vulnerabilities: counts },
    vulnerabilities,
    raw: parsed,
  };
};

const audits = workspaces.map(runAudit);
const unexcepted = audits.flatMap((audit) => audit.vulnerabilities
  .filter((advisory) => !isExcepted(advisory)));
const failedAudits = audits.filter((audit) => (
  audit.error
  || audit.raw.parseError
  || (audit.exitCode !== 0 && audit.vulnerabilities.length === 0)
));

const report = {
  generatedAt: new Date().toISOString(),
  command: `bun audit ${omitArg ? `${omitArg} ` : ''}${auditLevelArg} --json`,
  exceptionFile: existsSync(exceptionPath) ? 'security-audit-exceptions.json' : null,
  audits,
  auditLevel,
  unexceptedAtOrAboveThreshold: unexcepted,
  unexceptedHighOrCritical: unexcepted.filter((advisory) => (
    ['high', 'critical'].includes(String(advisory.severity).toLowerCase())
  )),
};

writeFileSync(path.join(reportsDir, 'dependency-audit.json'), `${JSON.stringify(report, null, 2)}\n`);

if (failedAudits.length > 0) {
  console.error(`Dependency audit failed to execute for ${failedAudits.length} workspace(s). Report: security-reports/dependency-audit.json`);
  process.exit(1);
}

if (unexcepted.length > 0 || audits.some((audit) => audit.raw.parseError)) {
  console.error(`Dependency audit failed with ${unexcepted.length} unexcepted finding(s) at or above ${auditLevel}. Report: security-reports/dependency-audit.json`);
  process.exit(1);
}

console.log(`Dependency audit passed for ${audits.length} workspace(s) at or above ${auditLevel}.`);
