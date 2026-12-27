const API_BASE = 'https://api.cloudflare.com/client/v4';
const DEFAULT_REQUIRED_DOMAINS = ['dip82eloip5zb.cloudfront.net'];

const normalizeDomain = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .replace(/^https?:\/\//, '')
  .replace(/\/.*$/, '')
  .replace(/:\d+$/, '');

const parseBoolean = (value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());

const token = String(process.env.CLOUDFLARE_API_TOKEN || '').trim();
const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const siteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();
const apply = parseBoolean(process.env.APPLY);
const requiredDomains = String(process.env.TURNSTILE_REQUIRED_DOMAINS || '')
  .split(',')
  .map(normalizeDomain)
  .filter(Boolean);

if (requiredDomains.length === 0) {
  requiredDomains.push(...DEFAULT_REQUIRED_DOMAINS);
}

if (!token || !accountId || !siteKey) {
  console.error('CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and TURNSTILE_SITE_KEY are required.');
  process.exit(1);
}

const api = async (method, endpoint, body) => {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return {
    ok: response.ok && payload.success !== false,
    status: response.status,
    errors: Array.isArray(payload.errors) ? payload.errors : [],
    result: payload.result,
  };
};

const readWidget = async () => {
  const direct = await api('GET', `/accounts/${accountId}/challenges/widgets/${siteKey}`);
  if (direct.ok && direct.result) {
    return { widget: direct.result, errors: [] };
  }

  const list = await api('GET', `/accounts/${accountId}/challenges/widgets?page=1&per_page=100`);
  if (!list.ok) {
    return { widget: null, errors: [...direct.errors, ...list.errors] };
  }
  const widgets = Array.isArray(list.result) ? list.result : [];
  const widget = widgets.find((entry) => entry?.sitekey === siteKey);
  return { widget: widget || null, errors: widget ? [] : direct.errors };
};

const current = await readWidget();
if (!current.widget) {
  console.error(JSON.stringify({
    ok: false,
    stage: 'read_widget',
    siteKey,
    errors: current.errors,
  }, null, 2));
  process.exit(1);
}

const existingDomains = (Array.isArray(current.widget.domains) ? current.widget.domains : [])
  .map(normalizeDomain)
  .filter(Boolean);
const mergedDomains = Array.from(new Set([...existingDomains, ...requiredDomains]));
const addedDomains = requiredDomains.filter((domain) => !existingDomains.includes(domain));
const changed = addedDomains.length > 0;

const summary = {
  ok: true,
  siteKey,
  widgetName: current.widget.name || null,
  mode: current.widget.mode || null,
  existingDomains,
  requiredDomains,
  addedDomains,
  changed,
  applied: false,
  verified: false,
};

if (!changed) {
  summary.verified = true;
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

if (!apply) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

const editableFields = ['name', 'mode', 'bot_fight_mode', 'clearance_level', 'ephemeral_id', 'offlabel', 'region'];
const updateBody = {
  name: current.widget.name,
  domains: mergedDomains,
};
for (const field of editableFields) {
  if (current.widget[field] !== undefined && current.widget[field] !== null) {
    updateBody[field] = current.widget[field];
  }
}

const update = await api('PUT', `/accounts/${accountId}/challenges/widgets/${siteKey}`, updateBody);
if (!update.ok) {
  console.error(JSON.stringify({
    ...summary,
    ok: false,
    stage: 'update_widget',
    status: update.status,
    errors: update.errors,
  }, null, 2));
  process.exit(1);
}

summary.applied = true;

const verified = await readWidget();
const verifiedDomains = (Array.isArray(verified.widget?.domains) ? verified.widget.domains : [])
  .map(normalizeDomain)
  .filter(Boolean);
summary.verified = requiredDomains.every((domain) => verifiedDomains.includes(domain));
summary.verifiedDomains = verifiedDomains;

if (!summary.verified) {
  summary.ok = false;
  console.error(JSON.stringify(summary, null, 2));
  process.exit(1);
}

console.log(JSON.stringify(summary, null, 2));
