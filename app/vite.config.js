import { execSync } from "node:child_process"
import fs from "node:fs"
import path from "path"
import react from "@vitejs/plugin-react"
import { defineConfig, loadEnv } from "vite"
import {
  FRONTEND_DEVELOPMENT_CONTENT_SECURITY_POLICY,
} from "./config/vercelRoutingContract.mjs"

const DEFERRED_ROUTE_PRELOAD_PATTERNS = [
  /^assets\/admin-/,
  /^assets\/commerce-flow-/,
  /^assets\/icu-locale-/,
  /^assets\/market-locale-/,
  /^assets\/discovery-/,
  /^assets\/market-messages-/,
  /^assets\/marketplace-/,
  /^assets\/product-experience-/,
]

const ADMIN_CHUNK_MATCHERS = [
  { pattern: /\/src\/pages\/Admin\/Dashboard\.jsx$/, chunk: 'admin-dashboard' },
  { pattern: /\/src\/pages\/Admin\/ClientDiagnosticsPanel\.jsx$/, chunk: 'admin-diagnostics' },
  { pattern: /\/src\/pages\/Admin\/Support\.jsx$/, chunk: 'admin-support' },
  { pattern: /\/src\/pages\/Admin\/ProductList\.jsx$/, chunk: 'admin-products' },
  { pattern: /\/src\/pages\/Admin\/ProductEdit\.jsx$/, chunk: 'admin-product-edit' },
  { pattern: /\/src\/pages\/Admin\/OrderList\.jsx$/, chunk: 'admin-orders' },
  { pattern: /\/src\/pages\/Admin\/Payments\.jsx$/, chunk: 'admin-payments' },
  { pattern: /\/src\/pages\/Admin\/Users\.jsx$/, chunk: 'admin-users' },
  { pattern: /\/src\/pages\/Admin\/RefundLedger\.jsx$/, chunk: 'admin-refunds' },
  { pattern: /\/src\/pages\/Admin\/EmailOps\.jsx$/, chunk: 'admin-email-ops' },
  { pattern: /\/src\/pages\/Admin\/StatusDashboard\.jsx$/, chunk: 'admin-status' },
]

const INTERNAL_CHUNK_MATCHERS = [
  { pattern: /\/src\/config\/generatedMarketMessages\.js$/, chunk: 'market-messages-base' },
  { pattern: /\/src\/config\/priorityMarketMessages\.js$/, chunk: 'market-messages-priority' },
  { pattern: /\/src\/config\/generatedLocaleMessages\.js$/, chunk: 'market-messages-locales' },
  { pattern: /\/src\/config\/generatedDynamicLocaleMessages\.js$/, chunk: 'market-messages-dynamic' },
  { pattern: /\/src\/config\/remainingUiLocaleMessages\.js$/, chunk: 'market-messages-ui' },
  { pattern: /\/src\/config\/localePolishMessages\.js$/, chunk: 'market-messages-polish' },
]

const VENDOR_CHUNK_GROUPS = [
  { name: 'vendor-react', test: /\/node_modules\/(?:react|react-dom|scheduler|react-error-boundary)\// },
  { name: 'vendor-router', test: /\/node_modules\/react-router(?:-dom)?\// },
  { name: 'vendor-intl', test: /\/node_modules\/(?:react-intl|intl-messageformat|@formatjs\/[^/]+)\// },
  { name: 'vendor-icons', test: /\/node_modules\/lucide-react\// },
  { name: 'vendor-toasts', test: /\/node_modules\/sonner\// },
  {
    name: 'vendor-firebase-analytics',
    test: /\/node_modules\/(?:firebase\/analytics(?:\/|$)|@firebase\/(?:analytics(?:-compat|-types)?|installations|log_event)(?:\/|$))/,
    priority: 11,
    includeDependenciesRecursively: false,
  },
  {
    name: 'vendor-firebase',
    test: /\/node_modules\/(?:firebase\/(?!analytics(?:\/|$))|@firebase\/(?!analytics(?:-compat|-types)?(?:\/|$)|installations(?:\/|$)|log_event(?:\/|$))[^/]+)\//,
  },
  { name: 'vendor-motion', test: /\/node_modules\/(?:framer-motion|motion-dom|motion-utils)\// },
  { name: 'vendor-livekit', test: /\/node_modules\/(?:livekit-client|@livekit\/[^/]+)\// },
  { name: 'vendor-markdown', test: /\/node_modules\/(?:react-markdown|remark-[^/]+|micromark[^/]*|mdast-[^/]+|hast-[^/]+|unified|vfile[^/]*|bail|trough|extend|is-plain-obj|ccount|decode-named-character-reference|devlop|longest-streak|markdown-table|property-information|space-separated-tokens|comma-separated-tokens|html-url-attributes|estree-util-is-identifier-name|inline-style-parser|style-to-js|style-to-object|trim-lines|unist-[^/]+|@ungap\/structured-clone)\// },
  { name: 'vendor-radix', test: /\/node_modules\/@radix-ui\// },
]

const resolveAppChunk = (id) => {
  const matchedInternalChunk = INTERNAL_CHUNK_MATCHERS.find(({ pattern }) => pattern.test(id));
  if (matchedInternalChunk) return matchedInternalChunk.chunk;

  const localePackMatch = id.match(/\/src\/config\/marketMessagePacks\/([a-z-]+)\.js$/);
  if (localePackMatch?.[1]) return `market-locale-${localePackMatch[1]}`;

  const icuCatalogMatch = id.match(/\/src\/i18n\/messages\/compiled\/([a-z-]+)\.json$/i);
  if (icuCatalogMatch?.[1]) return `icu-locale-${icuCatalogMatch[1].toLowerCase()}`;

  const matchedAdminChunk = ADMIN_CHUNK_MATCHERS.find(({ pattern }) => pattern.test(id));
  if (matchedAdminChunk) return matchedAdminChunk.chunk;
  if (id.includes('/src/pages/Marketplace/') || id.includes('/src/pages/Listing') || id.includes('/src/components/features/marketplace/')) {
    return 'marketplace';
  }
  if (id.includes('/src/pages/Checkout/') || id.includes('/src/pages/Orders/')) return 'commerce-flow';
  if (id.includes('/src/pages/Product') || id.includes('/src/components/features/product/')) return 'product-experience';
  // GlobalSearchBar is statically imported by the entry Navbar; forcing it into
  // the deferred discovery chunk creates an entry <-> discovery module cycle.
  if (id.includes('/src/utils/recommendationSignals')) return 'discovery';
}

const trimValue = (value = '') => (typeof value === 'string' ? value.trim() : '')

const firstNonEmptyValue = (...values) => values.map(trimValue).find(Boolean) || ''

const safeExec = (command) => {
  try {
    return execSync(command, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
  } catch {
    return ''
  }
}

const gitCommitSha = firstNonEmptyValue(
  process.env.VITE_RELEASE_SHA,
  process.env.GITHUB_SHA,
  safeExec('git rev-parse HEAD')
)

const shortCommitSha = gitCommitSha ? gitCommitSha.slice(0, 8) : ''

const releaseTarget = firstNonEmptyValue(
  process.env.VITE_DEPLOY_TARGET,
  process.env.DEPLOY_TARGET,
  process.env.VERCEL === '1' ? 'vercel' : '',
  process.env.NETLIFY === 'true' ? 'netlify' : '',
  process.env.RENDER === 'true' || process.env.RENDER_SERVICE_ID ? 'render' : '',
  process.env.CI ? 'ci' : 'local'
)

const releaseChannel = firstNonEmptyValue(
  process.env.VITE_RELEASE_CHANNEL,
  process.env.GITHUB_REF_NAME,
  process.env.NODE_ENV,
  'local'
)

const releaseSource = firstNonEmptyValue(
  process.env.VITE_RELEASE_SOURCE,
  process.env.GITHUB_ACTIONS ? 'github-actions' : '',
  process.env.CI ? 'ci' : '',
  'local'
)

const releaseInfo = Object.freeze({
  id: firstNonEmptyValue(
    process.env.VITE_RELEASE_ID,
    shortCommitSha ? `git-${shortCommitSha}` : '',
    `${releaseTarget}-unversioned`
  ),
  commitSha: gitCommitSha || 'unknown',
  shortCommitSha: shortCommitSha || 'unknown',
  deployTarget: releaseTarget,
  channel: releaseChannel,
  source: releaseSource,
  builtAt: firstNonEmptyValue(process.env.VITE_RELEASE_TIME, new Date().toISOString()),
})

const auraReleaseMetaPlugin = {
  name: 'aura-release-meta',
  transformIndexHtml() {
    return [
      { tag: 'meta', attrs: { name: 'aura-release-id', content: releaseInfo.id }, injectTo: 'head' },
      { tag: 'meta', attrs: { name: 'aura-release-commit', content: releaseInfo.shortCommitSha }, injectTo: 'head' },
      { tag: 'meta', attrs: { name: 'aura-release-target', content: releaseInfo.deployTarget }, injectTo: 'head' },
      { tag: 'meta', attrs: { name: 'aura-release-channel', content: releaseInfo.channel }, injectTo: 'head' },
      { tag: 'meta', attrs: { name: 'aura-release-built-at', content: releaseInfo.builtAt }, injectTo: 'head' },
    ]
  },
}

// frame-ancestors is ignored in a <meta> CSP (browsers log an error for it);
// framing protection is enforced by the dev server's response header instead.
const DEVELOPMENT_META_CONTENT_SECURITY_POLICY = FRONTEND_DEVELOPMENT_CONTENT_SECURITY_POLICY
  .split(';')
  .map((directive) => directive.trim())
  .filter((directive) => directive && !directive.toLowerCase().startsWith('frame-ancestors'))
  .join('; ')

const auraDevelopmentCspPlugin = {
  name: 'aura-development-csp',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace(
      /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")[^"]*("\s*\/?>)/,
      `$1${DEVELOPMENT_META_CONTENT_SECURITY_POLICY}$2`
    )
  },
}

// Static hosts that fall back to 404.html (GitHub Pages, plain S3 website
// hosting) need a copy of the built app shell so deep links such as
// /assistant boot the SPA instead of returning a host 404 page. Emitted after
// hashing so it references the same content-hashed assets as index.html.
const auraSpaFallbackPlugin = {
  name: 'aura-spa-404-fallback',
  apply: 'build',
  writeBundle(options, bundle) {
    const indexAsset = bundle['index.html']
    if (!indexAsset || !options.dir) return
    const source = indexAsset.type === 'asset'
      ? Buffer.from(indexAsset.source)
      : Buffer.from(indexAsset.code)
    fs.writeFileSync(path.join(options.dir, '404.html'), source)
  },
}

const resolveDevApiProxyTarget = (mode) => {
  const env = loadEnv(mode, process.cwd(), '')
  // The browser client on localhost always talks to same-origin /api (see
  // resolveApiBaseUrl). Point that proxy at VITE_DEV_API_PROXY_TARGET when set,
  // otherwise at the local backend. VITE_API_URL is deliberately not reused:
  // a .env.local pointing at a deployed API used to hijack local /api traffic.
  const rawTarget = firstNonEmptyValue(
    process.env.VITE_DEV_API_PROXY_TARGET,
    env.VITE_DEV_API_PROXY_TARGET,
    'http://127.0.0.1:5000/api'
  )

  try {
    const url = new URL(rawTarget)
    url.pathname = trimValue(url.pathname).replace(/\/api\/?$/i, '') || '/'
    url.search = ''
    url.hash = ''
    return trimValue(url.toString()).replace(/\/+$/, '')
  } catch {
    return 'http://127.0.0.1:5000'
  }
}

const createProxyConfig = (target) => ({
  target,
  changeOrigin: true,
  secure: false,
})

const DEV_SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': FRONTEND_DEVELOPMENT_CONTENT_SECURITY_POLICY,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  // credentialless (not require-corp): third-party telemetry without CORP
  // headers (e.g. Datadog RUM) must load in local dev/preview. Production
  // static hosts send no COEP header at all; this is dev-only.
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(self), usb=(), serial=(), bluetooth=()',
  'Cache-Control': 'no-store',
})

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const devApiProxyTarget = resolveDevApiProxyTarget(mode)

  return {
  base: '/',
  define: {
    __AURA_RELEASE__: JSON.stringify(releaseInfo),
  },
  build: {
    // Sourcemaps are always emitted, comment included: the
    // sourceMappingURL reference keeps every build of a commit byte-identical.
    // Render, Railway and Vercel all build from source, and the cross-lane
    // coherence gate compares content-hashed asset filenames — a per-build
    // comment difference shatters parity and fails the release.
    //
    // The .map FILES are the actual leak (unminified source is publicly
    // downloadable, and no host config blocks /assets/*.map). They are
    // removed AFTER the build by the postbuild script
    // (scripts/strip-deploy-sourcemaps.mjs) for every build except the
    // Sentry release pipeline (AURA_KEEP_SOURCEMAPS=true), which keeps them
    // for the upload; the CI deploy strip step then removes them from that
    // build's payload before publish. Post-build (never in-build) deletion
    // is load-bearing: chunk filenames are content hashes that include the
    // map, so removing maps before the hashes finalize renames the JS/CSS
    // and re-shatters the parity this is meant to protect.
    //
    // The keep-maps flag is deliberately NOT a VITE_-prefixed var: Vite
    // inlines every VITE_* var into import.meta.env (referenced or not), so
    // a CI-only keep-maps flag under the VITE_ prefix changed the bundle
    // bytes themselves and the shared artifact could never byte-match the
    // render/railway/vercel source builds. A non-VITE_ name never reaches
    // the bundle.
    sourcemap: true,
    // LiveKit's vendor ESM bundle is route-split but lands just above Vite's 500 kB default.
    chunkSizeWarningLimit: 520,
    modulePreload: {
      resolveDependencies(_filename, deps) {
        return deps.filter((dependency) => !DEFERRED_ROUTE_PRELOAD_PATTERNS.some((pattern) => pattern.test(dependency)));
      },
    },
    rollupOptions: {
      output: {
        // Vite 8 / Rolldown migrates output.manualChunks into a single
        // codeSplitting group with includeDependenciesRecursively enabled.
        // Declaring vendor families first keeps their dependency closures
        // (markdown parsers, motion internals, Firebase SDK) out of route
        // chunks so admin-dashboard is not the de facto shared chunk.
        codeSplitting: {
          groups: [
            ...VENDOR_CHUNK_GROUPS.map((group) => ({
              ...group,
              priority: group.priority ?? 10,
              includeDependenciesRecursively: group.includeDependenciesRecursively ?? true,
            })),
            {
              debugName: 'aura-app-chunks',
              priority: 0,
              includeDependenciesRecursively: false,
              name: (id) => resolveAppChunk(id),
            },
          ],
        },
      },
    },
  },
  server: {
    allowedHosts: ['host.docker.internal'],
    headers: DEV_SECURITY_HEADERS,
    proxy: {
      '/api': createProxyConfig(devApiProxyTarget),
      '/health': createProxyConfig(devApiProxyTarget),
      '/uploads': createProxyConfig(devApiProxyTarget),
    },
  },
  plugins: [react(), auraDevelopmentCspPlugin, auraReleaseMetaPlugin, auraSpaFallbackPlugin],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  }
})
