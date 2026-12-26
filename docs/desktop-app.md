# Aura Marketplace Desktop

This repo includes an Electron wrapper that turns the frontend into downloadable desktop apps for Windows, macOS, and Linux.

## What It Does

- Builds the React frontend from `app/`
- Starts a local desktop runtime on `127.0.0.1`
- Proxies `/api`, `/health`, `/uploads`, and `socket.io` traffic to the configured backend origin
- Packages Windows, macOS, and Linux artifacts with `electron-builder`
- Publishes release artifacts through GitHub Releases
- Checks the latest release channel for automatic desktop app updates

The packaged app uses the configured hosted backend origin:

- `AURA_DESKTOP_BACKEND_ORIGIN`
- `AURA_DESKTOP_AUTH_FRONTEND_ORIGIN`
- `AURA_DESKTOP_AUTH_ALLOWED_ORIGINS`

For local development only, set `NODE_ENV=development` before using a loopback HTTP override. Packaged and unset-runtime builds require HTTPS. Override that target at launch or build time with:

- PowerShell: `$env:AURA_DESKTOP_BACKEND_ORIGIN='http://127.0.0.1:5000'`
- PowerShell: `$env:AURA_DESKTOP_AUTH_FRONTEND_ORIGIN='https://dip82eloip5zb.cloudfront.net'`

## Hosted Desktop Login Bridge

Desktop browser sign-in opens the hosted CloudFront route `/desktop-login` instead of the full local app. The hosted page keeps the same Firebase, OTP, social, Turnstile, backend custom-token, audit, and rate-limit flow as the normal login screen, but it returns the completed session to the desktop runtime through a one-time loopback callback.

Security invariants for this bridge:

- The desktop runtime generates a short-lived `desktopAuthRequest` and secret for every browser handoff.
- The hosted page can only post the custom token to an explicit loopback callback such as `http://localhost:47831/desktop-auth/complete`.
- The local callback accepts CORS and Private Network Access preflights only from `AURA_DESKTOP_AUTH_FRONTEND_ORIGIN` plus any comma-separated entries in `AURA_DESKTOP_AUTH_ALLOWED_ORIGINS`.
- The page CSP allows the loopback callback but does not relax API/backend origins for arbitrary hosts.
- The desktop app receives only a Firebase custom token result, never Firebase Admin secrets or backend signing material.

## Development-Only Owner Desktop Access

Owner desktop access is a local development convenience only. It is not a production recovery mechanism, does not replace a passkey, and is not a general user bypass.

Packaged desktop builds never expose or accept this shared-key path, even when inherited environment variables contain a key. The production backend also rejects it unconditionally. Owners use the same hosted browser and verified passkey flow as every other privileged account.

Server-side requirements:

- `NODE_ENV` must not be `production`
- `AURA_DESKTOP_OWNER_ACCESS_ENABLED=true`
- `AURA_DESKTOP_OWNER_FIREBASE_UID=<owner Firebase uid>`
- `AURA_DESKTOP_OWNER_ACCESS_KEY=<high-entropy owner key>` or `AURA_DESKTOP_OWNER_ACCESS_KEY_BASE64=<base64url key>`

Desktop-side requirements:

- `AURA_DESKTOP_OWNER_ACCESS_ENABLED=true`
- `AURA_DESKTOP_OWNER_FIREBASE_UID=<same owner Firebase uid configured on the local backend>`
- `AURA_DESKTOP_OWNER_ACCESS_KEY=<same high-entropy owner key>` or `AURA_DESKTOP_OWNER_ACCESS_KEY_FILE=<local uncommitted key file>`

Security invariants:

- The desktop app never sends an owner UID, email, role, or privilege claim.
- The backend maps a valid owner assertion only to `AURA_DESKTOP_OWNER_FIREBASE_UID`.
- Every request signs a fresh request id, timestamp, and nonce with HMAC-SHA256.
- Assertions expire quickly and are rejected on replay within the backend process.
- Missing, short, or mismatched keys fail closed.

## Commands

- `npm run desktop:start`
  - Builds the frontend and opens the Electron desktop shell locally.
- `npm run desktop:pack`
  - Creates an unpacked desktop app directory for quick inspection.
- `npm run desktop:dist`
  - Builds the default Windows x64 installer and portable app into `desktop-release/`.
- `npm run desktop:dist:win:all`
  - Builds Windows x64, ARM64, and 32-bit installer/portable artifacts.
- `npm run desktop:dist:mac`
  - Builds macOS DMG and ZIP artifacts for Apple Silicon and Intel Macs. Run this on macOS.
- `npm run desktop:dist:linux`
  - Builds Linux AppImage, Deb, RPM, and tar.gz artifacts for x64 and ARM64. Run this on Linux.
- `npm run desktop:dist:portable`
  - Builds a portable Windows x64 executable into `desktop-release/`.

## Module Layout

The desktop shell is plain CommonJS. Each module owns one concern:

- `main.cjs` — app lifecycle, window creation, IPC handlers, Electron wiring
- `preload.cjs` — the `contextBridge` surface exposed as `window.auraDesktop`
- `autoUpdatePolicy.cjs` — update-check eligibility, throttling, and prompt policy
- `windowChrome.cjs` — window geometry and sandboxed `webPreferences`
- `runtimeServer.cjs` — composition root: HTTP assembly and server lifecycle only
- `runtimeConfig.cjs` — origins, ports, loopback and DNS-rebinding guards
- `backendProxy.cjs` — the proxy to the hosted backend
- `desktopAuthProtocol.cjs` — the stateless browser sign-in handoff contract
- `desktopAuthBroker.cjs` — the per-request sign-in lifecycle
- `securityPolicy.cjs` — navigation, window-open, permission, and IPC-sender policy
- `autoUpdatePolicy.cjs`, `windowChrome.cjs` — decisions extracted from `main.cjs`
- `secureStorage.cjs` — OS-keychain-backed storage for renderer secrets
- `startupReliability.cjs` — startup URL, reveal, and load-safety helpers

`runtimeServer.cjs` re-exports the names its consumers resolve, so `main.cjs`, `runtimeServer.test.cjs`, and `scripts/desktop/verify-packaged-runtime.mjs` all keep loading from one entry point.

Two checks read these files as **text** rather than importing them, so moving security-sensitive code between them silently disarms the check:

- `scripts/security-harness-check.mjs` asserts the backend proxy verifies TLS by default, reading `backendProxy.cjs` and `runtimeConfig.cjs`
- `server/scripts/audit_production_hardening_contract.js` forbids raw-IP and sslip.io backend origins across the routing surfaces, including `runtimeConfig.cjs`

If you move code between these modules, update both files.

## Verification

These run in the `desktop-package-smoke` CI job whenever `desktop/**` changes.

- `npm run lint:desktop`
  - Parses every `desktop/*.cjs` with the Node parser. This is a **syntax** floor, not a style linter.
- `npm run lint:node`
  - Real ESLint (`eslint.config.mjs`) over `desktop/` and `scripts/`. `desktop/` runs the correctness rules plus `no-undef`, which is the rule that catches a constant destructured from a module that does not export it — a silent `undefined` that disables a guard instead of raising.
  - `app/` keeps its own ESLint project in `app/eslint.config.js`; the two do not overlap.
- `npm run test:desktop`
  - Runs the `desktop/*.test.cjs` suites with the Node test runner. Note the quoted glob — `node --test desktop/` fails, because Node 24 reads a bare directory as a module path, and `cmd.exe` does not expand the glob itself.
- `npm run test:desktop:boot`
  - Launches the real Electron shell and asserts a window reached the loopback runtime origin at `/login`, that the runtime serves the built SPA, that the DNS-rebinding `Host` guard answers a foreign header with `421`, and that the process stays alive.
  - Requires `npm run desktop:frontend:build` first. On a headless Linux runner, wrap it in `xvfb-run -a`.
  - Close any running dev instance first: Electron's single-instance lock makes a second shell exit before the window loads.
  - The shell is launched unpackaged with `AURA_DESKTOP_BOOT_SMOKE=1`, which makes `desktop/main.cjs` report the loaded URL and skip the rest of boot. The hook is gated on `!app.isPackaged`, so it cannot run in a shipped build.
  - It also reports the two startup figures the shell logs — the perceived reveal and the interactive backstop — and enforces both. The reveal budget additionally fails the build when `AURA_DESKTOP_STARTUP_STRICT=1`, which CI sets.
- `node scripts/desktop/verify-packaged-runtime.mjs`
  - Packaging assertion, run against `desktop-release/linux-unpacked`. Extracts `app.asar` and `require()`s the packaged runtime to prove `config/backend-origin.json` shipped and resolves.

## Desktop Startup Budget

`desktop/startupReliability.cjs` defines two budgets, because "startup" is two different numbers and conflating them hides a regression in either one.

**Reveal** (`DEFAULT_DESKTOP_STARTUP_BUDGET_MS = 3000`) budgets the phase a user actually perceives: the launch shell painting and the window being shown. It is recorded on every path that can reveal the window — `ready-to-show`, the 8-second fallback, and `did-fail-load` — so a slow first paint or a failed load still produces a real measurement.

**Interactive** (`DEFAULT_DESKTOP_INTERACTIVE_BACKSTOP_MS = 6000`) is a deliberately loose backstop on the full `/login` navigation resolving. It is enforced by `boot-smoke` unconditionally, not behind `AURA_DESKTOP_STARTUP_STRICT`, because a reveal-only budget cannot catch a hung SPA: a 10-second navigation hang would still show a fast splash and pass.

This split replaced a single measurement taken at `loadURL` resolution. That number was consistently ~2.6s behind the reveal — measured 513–953ms to show the window against 3159–3742ms to resolve `/login` — so a build that felt fast was reported as 21% over budget. Budgeting the navigation penalised exactly the change (an early reveal) that improved perceived startup.

Current measurements, unpackaged dev build on Windows:

- Reveal: 262–585ms against the 3000ms budget.
- Interactive: 1626–3865ms against the 6000ms backstop.

CI sets `AURA_DESKTOP_STARTUP_STRICT=1` on the boot step, so the reveal budget is enforced on every `desktop/**` change. Reveal holds 83–91% headroom, so normal machine variance does not fail a build.

Set `AURA_DESKTOP_TRACE_BOOT=1` locally to print a per-phase breakdown (`enter`, `browserwindow-created`, `runtime-kickoff`, `did-finish-load`, `ready-to-show`, `after-app-load`) to stderr. That trace is what located the two costs below.

The dominant remaining cost is the SPA's own parse, React mount, and Firebase initialisation — renderer CPU, not the local runtime server, which accounts for well under 100ms. Loopback requests against the warm runtime serve in 5–24ms. Replacing `desktop/runtimeServer.cjs` with another JavaScript runtime does not move the reveal number; it only adds a process to start.

Two startup costs that were removed rather than budgeted:

- The launch shell renders its mark at 58×58 CSS px but was inlining a 512px source, base64-encoded into a ~676KB data URL Chromium had to decode and paint before the real load could begin. It now ships a dedicated 192px launch icon (`app-launch-icon.png`) as a separate `extraResources` entry, because `resolveIconPath()` feeds `BrowserWindow`'s `icon:` and must stay 512px for taskbar densities.
- The runtime server now starts concurrently with the launch-shell load rather than after it, and performs one throwaway warmup `GET /` after `listen()`. The first request through a fresh express + node:http stack measured 218ms against 5–24ms warm, and running the two phases in series put that cost directly on the critical path.

## Desktop Bundle Size

`build.extraResources` copies the whole of `app/dist` into the installer, so the packaged artifact carries every route chunk and image whether or not a given user ever navigates to it.

Current shape, from a fresh `npm run desktop:frontend:build`:

- `app/dist` totals ~33 MB: ~19.6 MB of JS, ~12.6 MB of PNG, the rest CSS/icons/HTML.
- Only ~1.2 MB raw (~333 KB gzip) is fetched at first paint. The rest is route-split and lazy-loaded — `check_bundle_budget.mjs` measures eager shell JS specifically so lazy chunks do not count against first-load budgets.
- Electron plus its bundled Chromium accounts for roughly 330 MB of the ~364 MB packaged artifact. Everything Aura itself ships is the ~33 MB above, so frontend asset work moves the installer by single-digit percentages while the browser engine dominates it by an order of magnitude.

The ~12.6 MB of PNG is seeded demo catalogue imagery (`nano_*`, `banner_*`) referenced by `server/seeders/data/products.js` and `server/seeders/update_images.js` as `/assets/...` paths served to the storefront. It is fixture data, but it is load-bearing for the seeded development catalogue: deleting it to shrink the installer would break local and staging seeds. Reducing it means converting those images to a modern format and updating the seed data to match, which is a deliberate change with visual-review cost, not a build tweak.

## First-Time Setup

1. Install root dependencies:
   - `npm install`
2. Make sure app dependencies are installed:
   - `npm --prefix app install`
3. Configure the frontend auth env in `app/.env` or the release environment:
   - `VITE_FIREBASE_API_KEY`
   - `VITE_FIREBASE_AUTH_DOMAIN`
   - `VITE_FIREBASE_PROJECT_ID`
   - `VITE_FIREBASE_STORAGE_BUCKET`
   - `VITE_FIREBASE_MESSAGING_SENDER_ID`
   - `VITE_FIREBASE_APP_ID`
4. Start or package the desktop app with one of the commands above.

## Output

Installer artifacts are written to:

- `desktop-release/`

Typical latest-download artifact names:

- `Aura-Marketplace-Windows-x64-Setup.exe`
- `Aura-Marketplace-Windows-arm64-Setup.exe`
- `Aura-Marketplace-Windows-ia32-Setup.exe`
- `Aura-Marketplace-Windows-x64-Portable.exe`
- `Aura-Marketplace-macOS-arm64.dmg`
- `Aura-Marketplace-macOS-x64.dmg`
- `Aura-Marketplace-Linux-x86_64.AppImage`
- `Aura-Marketplace-Linux-amd64.deb`
- `Aura-Marketplace-Linux-x86_64.rpm`
- `Aura-Marketplace-Linux-x64.tar.gz`

## Automated Releases And Updates

The workflow at `.github/workflows/desktop-release.yml` builds all desktop targets when called by `.github/workflows/production-cicd.yml` and on manual dispatch.

- Each run stamps a unique desktop version like `1.0.<run_number>`.
- The workflow creates a GitHub Release tag like `desktop-v1.0.42`.
- Release builds fail before packaging if the required `VITE_FIREBASE_*` web auth variables are missing or still set to placeholders.
- Release assets use stable names so the gateway can always link to the latest build.
- Installed apps use `electron-updater` and the GitHub Release metadata files (`latest.yml`, `latest-mac.yml`, and `latest-linux.yml`) to discover updates.
- Packaged apps check for updates on startup and every four hours while running.
- Updates download automatically; when ready, users can restart immediately or install on next quit.
- Free production release publishing allows unsigned Windows builds. CI and deploy gates still have to pass before the latest release channel moves, but unsigned Windows installers can show Microsoft Defender SmartScreen warnings.

## Realtime, Calls, And Notifications

- The Electron shell grants camera, microphone, desktop notification, fullscreen, and screen-share permissions only to the trusted Aura runtime origins.
- Desktop windows run with background throttling disabled so active calls and socket heartbeats are not aggressively paused when the app is behind another window.
- macOS builds include camera and microphone usage descriptions for system privacy prompts.
- Foreground chat/call/notification delivery uses the same socket and LiveKit lanes as the web app. Desktop system notifications are shown through the Electron runtime when the OS allows notifications.

Manual release with a specific version:

- Open the `Desktop Release` GitHub Actions workflow.
- Run workflow with a version such as `1.1.0`.

## Gateway Downloads

The gateway page at `gateway/index.html` includes a desktop downloads section. It links to:

- Windows installers and portable builds
- macOS Apple Silicon and Intel builds
- Linux AppImage, Deb, RPM, and tar.gz builds
- GitHub latest release notes

The gateway deploy workflow publishes the page to:

- `https://aura-gateway.vercel.app/`

The gateway buttons start with a safe fallback to the GitHub releases page, then use the GitHub latest-release API to resolve each button to its exact asset URL once the asset exists. This avoids sending users to raw 404 pages before the first full release has been published.

## Production Signing Notes

The free release path publishes unsigned Windows builds and does not require paid signing. For a production experience like major desktop apps, release artifacts need platform trust:

- Windows: add either an Authenticode PFX certificate through `WINDOWS_CODE_SIGNING_CERTIFICATE_BASE64` and `WINDOWS_CODE_SIGNING_CERTIFICATE_PASSWORD`, or Microsoft Trusted Signing secrets through the Azure signing variables documented in `docs/ci-cd.md`. CI signs and verifies Windows `.exe` files only when `require_windows_signing=true` or a complete signing path is intentionally configured for the run.
- macOS: add Apple Developer ID signing and notarization credentials.
- Linux: publish checksums and optionally sign release checksums with GPG.

The gateway exposes GitHub-provided SHA-256 release asset digests for ready desktop and mobile downloads. These checksums
let users verify file integrity after download, but they do not make unsigned Windows or macOS builds equivalent to
signed/notarized public releases.

The desktop release workflow also attaches `Aura-Desktop-SHA256SUMS-<version>.txt` to each GitHub Release and builds the
release notes from the actual artifact list. The release page should name the right package per operating system, show
the gated workflow/source commit, and keep signing status separate from checksum integrity.

To create the Windows certificate secret from a `.pfx` file, run this locally and paste the output into the GitHub secret:

- PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\aura-code-signing.pfx"))`

Without trusted Windows signing, users may see Microsoft Defender SmartScreen warnings even though the files are generated by CI. Free unsigned builds are usable, but Windows will not treat them like a trusted big-company app. A paid OV or EV Windows code-signing certificate is required to reduce or remove that warning for public users. EV certificates usually gain SmartScreen trust fastest; OV certificates may still need reputation to build over time.

Portable Windows builds are provided for users who cannot run an installer, but normal installed packages are the primary auto-update path.

## Notes

- The desktop build packages the frontend only. It does not bundle MongoDB or the Express backend runtime.
- Internet access is still required unless you point `AURA_DESKTOP_BACKEND_ORIGIN` at a reachable backend.
- This keeps backend secrets out of the desktop installer while still giving users a proper downloadable app experience.
