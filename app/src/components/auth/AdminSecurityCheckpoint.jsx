import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { authApi, getDuoStepUpUrl } from '@/services/api/authApi';
import { useStableIcuMessages } from '@/i18n/useStableIcuMessages';
import { resolveCheckpointPresentation } from '@/components/features/auth/AuthCheckpointLayer';

export const ADMIN_SECURITY_UI_ENABLED = String(
    import.meta.env.VITE_ADMIN_SECURITY_STATE_ENGINE_V2 || 'false'
).trim().toLowerCase() === 'true';

// Admin assurance is separate from login MFA: a desktop-handoff session can be
// fully `authenticated` for login while the server still reports
// ADMIN_CHALLENGE_REQUIRED for admin routes. The checkpoint must therefore own
// every signed-in admin visit, not only the login-level `mfa_challenge_required`
// state — otherwise the dashboard mounts and its admin calls come back as the
// fabric's cloaked 404s. Device/bootstrap states still render their own gates.
export const shouldUseAdminSecurityCheckpoint = ({
    pathname = '',
    status = '',
    currentUser = null,
    roles = null,
    mfaChallenge = null,
    mfaPolicy = null,
} = {}) => Boolean(
    ADMIN_SECURITY_UI_ENABLED
    && String(pathname || '').startsWith('/admin')
    && (status === 'authenticated' || status === 'mfa_challenge_required')
    && currentUser
    && (
        roles?.isAdmin
        || resolveCheckpointPresentation({
            challenge: mfaChallenge,
            policy: mfaPolicy,
        }).isAdmin
    )
);

const buildStateCopy = (t) => ({
    ACCOUNT_DISABLED: {
        badge: t('admin.security.accountDisabled.badge', {}, 'Account unavailable'),
        title: t('admin.security.accountDisabled.title', {}, 'This admin account cannot continue.'),
        body: t('admin.security.accountDisabled.body', {}, 'The server reports that the account is disabled or suspended. Contact a security administrator before trying again.'),
    },
    EMAIL_VERIFICATION_REQUIRED: {
        badge: t('admin.security.emailVerification.badge', {}, 'Identity check'),
        title: t('admin.security.emailVerification.title', {}, 'Verify the admin email first.'),
        body: t('admin.security.emailVerification.body', {}, 'Admin security setup starts only after the identity provider confirms this email address.'),
    },
    NOT_AUTHORIZED_AS_ADMIN: {
        badge: t('admin.security.notAuthorized.badge', {}, 'Access denied'),
        title: t('admin.security.notAuthorized.title', {}, 'This account is not authorized for admin access.'),
        body: t('admin.security.notAuthorized.body', {}, 'Admin role and allowlist decisions come from the server and cannot be changed on this page.'),
    },
    PRIMARY_REAUTH_REQUIRED: {
        badge: t('admin.security.primaryReauth.badge', {}, 'Fresh sign-in required'),
        title: t('admin.security.primaryReauth.title', {}, 'Sign in again before continuing.'),
        body: t('admin.security.primaryReauth.body', {}, 'Recovery and admin verification require a recent primary sign-in. Your destination will be preserved in memory for this sign-in flow.'),
    },
    ADMIN_CHALLENGE_REQUIRED: {
        badge: t('admin.security.challenge.badge', {}, 'Admin verification'),
        title: t('admin.security.challenge.title', {}, 'Verify an approved admin factor.'),
        body: t('admin.security.challenge.body', {}, 'Use the admin passkey registered for this browser, or complete Duo when it is available. If no approved admin passkey is registered for this browser, ask an operator for a recovery grant below to enroll one. Verification creates only a short-lived server session assurance.'),
    },
    ADMIN_RECOVERY_REQUIRED: {
        badge: t('admin.security.recovery.badge', {}, 'Supervised recovery'),
        title: t('admin.security.recovery.title', {}, 'An approved admin factor must be enrolled.'),
        body: t('admin.security.recovery.body', {}, 'No approved admin factor is usable on this browser. Ask an authorized operator for a short-lived, one-time recovery grant, then paste it below to enroll a new admin passkey for this browser. The grant cannot open the admin console by itself.'),
    },
    ADMIN_ENROLLMENT_REQUIRED: {
        badge: t('admin.security.enrollment.badge', {}, 'Enroll admin passkey'),
        title: t('admin.security.enrollment.title', {}, 'Create the required admin passkey.'),
        body: t('admin.security.enrollment.body', {}, 'Your recovery grant is now bound to this browser session. Complete the passkey ceremony before the authority expires.'),
    },
    ADMIN_PROVIDER_UNAVAILABLE: {
        badge: t('admin.security.providerUnavailable.badge', {}, 'Provider unavailable'),
        title: t('admin.security.providerUnavailable.title', {}, 'Admin verification is temporarily unavailable.'),
        body: t('admin.security.providerUnavailable.body', {}, 'The server cannot reach or safely configure an approved admin verification provider. Access remains locked.'),
    },
    ADMIN_SECURITY_CONFIGURATION_ERROR: {
        badge: t('admin.security.configurationError.badge', {}, 'Configuration lock'),
        title: t('admin.security.configurationError.title', {}, 'Admin security configuration is incomplete.'),
        body: t('admin.security.configurationError.body', {}, 'The backend failed its admin security contract. Access remains locked until an operator repairs the configuration.'),
    },
});

const normalizeError = (error, t) => {
    if (error?.name === 'NotAllowedError') {
        return t('admin.security.error.passkeyCancelled', {}, 'The passkey prompt was cancelled, timed out, or could not use this authenticator. No security state was changed.');
    }
    return error?.data?.message
        || error?.message
        || t('admin.security.error.generic', {}, 'The security checkpoint could not be completed.');
};

const safeReturnPath = (location) => {
    const candidate = `${location?.pathname || '/admin'}${location?.search || ''}${location?.hash || ''}`;
    return candidate.startsWith('/') && !candidate.startsWith('//') ? candidate : '/admin';
};

export const AdminSecurityCheckpoint = ({ auth, children }) => {
    const t = useStableIcuMessages();
    const location = useLocation();
    const navigate = useNavigate();
    const mountedRef = useRef(true);
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(ADMIN_SECURITY_UI_ENABLED);
    const [busy, setBusy] = useState('');
    const [grant, setGrant] = useState('');
    const [error, setError] = useState('');

    const refresh = useCallback(async () => {
        if (!ADMIN_SECURITY_UI_ENABLED) return;
        setLoading(true);
        setError('');
        try {
            // Always prove the current Firebase identity on the status check.
            // A cookie-only call would resolve whichever browser session is
            // still on disk (possibly a different account) instead of the
            // admin who just signed in. The server replaces that cookie with
            // a session minted from this bearer proof.
            const next = await authApi.getAdminSecurityStatus({
                firebaseUser: auth?.currentUser,
                useFirebaseBearer: true,
            });
            if (mountedRef.current) setStatus(next);
        } catch (requestError) {
            if (mountedRef.current) setError(normalizeError(requestError, t));
        } finally {
            if (mountedRef.current) setLoading(false);
        }
    }, [auth?.currentUser, t]);

    useEffect(() => {
        mountedRef.current = true;
        refresh();
        return () => {
            mountedRef.current = false;
        };
    }, [refresh]);

    if (!ADMIN_SECURITY_UI_ENABLED) return children;
    if (!loading && status?.enabled === true && status?.state === 'ADMIN_VERIFIED') return children;

    const state = status?.enabled === false
        ? 'ADMIN_SECURITY_CONFIGURATION_ERROR'
        : (status?.state || '');
    const copy = buildStateCopy(t)[state] || {
        badge: t('admin.security.default.badge', {}, 'Admin security checkpoint'),
        title: t('admin.security.default.title', {}, 'Checking admin security state.'),
        body: t('admin.security.default.body', {}, 'The server is resolving the required verification path.'),
    };
    const canExchangeRecoveryGrant = Boolean(
        status?.actions?.canExchangeRecoveryGrant
        && ['ADMIN_CHALLENGE_REQUIRED', 'ADMIN_RECOVERY_REQUIRED'].includes(state)
    );
    const returnTo = safeReturnPath(location);

    const run = async (name, operation, { signOutAfter = false } = {}) => {
        if (busy) return;
        setBusy(name);
        setError('');
        try {
            await operation();
            if (signOutAfter) {
                setGrant('');
                await Promise.resolve(auth?.logout?.()).catch(() => {});
                navigate('/login', { replace: true, state: { from: returnTo } });
                return;
            }
            await refresh();
        } catch (operationError) {
            setError(normalizeError(operationError, t));
        } finally {
            if (mountedRef.current) setBusy('');
        }
    };

    const signOut = () => {
        setGrant('');
        Promise.resolve(auth?.logout?.())
            .catch(() => {})
            .finally(() => navigate('/login', { replace: true, state: { from: returnTo } }));
    };

    return (
        <main className="flex min-h-[72vh] items-center justify-center bg-slate-950 px-4 py-12 text-slate-100">
            <section
                className="w-full max-w-2xl rounded-3xl border border-cyan-300/15 bg-slate-950/90 p-6 shadow-glass sm:p-9"
                aria-labelledby="admin-security-title"
                aria-busy={loading || Boolean(busy)}
            >
                <div className="inline-flex rounded-full border border-cyan-300/20 bg-cyan-300/10 px-3 py-1 text-[11px] font-black uppercase tracking-[0.22em] text-cyan-100">
                    {loading ? t('admin.security.loading.badge', {}, 'Checking server policy') : copy.badge}
                </div>
                <h1 id="admin-security-title" className="mt-5 text-3xl font-black text-white">
                    {loading ? t('admin.security.loading.title', {}, 'Resolving the admin checkpoint…') : copy.title}
                </h1>
                <p className="mt-4 text-sm leading-6 text-slate-300">
                    {loading
                        ? t('admin.security.loading.body', {}, 'No admin content is loaded until the backend returns an authoritative security state.')
                        : copy.body}
                </p>

                {canExchangeRecoveryGrant ? (
                    <form
                        className="mt-7 rounded-2xl border border-white/10 bg-white/[0.035] p-5"
                        onSubmit={(event) => {
                            event.preventDefault();
                            run('exchange', async () => {
                                await authApi.exchangeAdminRecoveryGrant(grant, {
                                    firebaseUser: auth?.currentUser,
                                });
                                setGrant('');
                            });
                        }}
                    >
                        <label htmlFor="admin-recovery-grant" className="block text-sm font-bold text-white">
                            {t('admin.security.recoveryGrant.label', {}, 'One-time recovery grant')}
                        </label>
                        <p id="admin-recovery-help" className="mt-2 text-xs leading-5 text-slate-400">
                            {t('admin.security.recoveryGrant.help', {}, 'Paste the operator-issued grant to enroll an approved admin passkey for this browser. It stays only in this field until exchange and is never saved in browser storage.')}
                        </p>
                        <input
                            id="admin-recovery-grant"
                            type="password"
                            autoComplete="off"
                            spellCheck="false"
                            value={grant}
                            onChange={(event) => setGrant(event.target.value)}
                            aria-describedby="admin-recovery-help"
                            className="mt-4 w-full rounded-xl border border-white/10 bg-slate-900 px-4 py-3 font-mono text-sm text-white outline-none ring-cyan-300/50 focus:ring-2"
                        />
                        <button
                            type="submit"
                            disabled={busy || grant.trim().length < 32}
                            className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full bg-cyan-300 px-5 py-3 text-sm font-black uppercase tracking-[0.14em] text-slate-950 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                            {busy === 'exchange'
                                ? t('admin.security.recoveryGrant.exchanging', {}, 'Exchanging…')
                                : t('admin.security.recoveryGrant.continue', {}, 'Continue to passkey setup')}
                        </button>
                    </form>
                ) : null}

                {!loading && state === 'ADMIN_ENROLLMENT_REQUIRED' ? (
                    <button
                        type="button"
                        disabled={Boolean(busy)}
                        onClick={() => run('enroll', () => authApi.enrollAdminRecoveryPasskey({
                            firebaseUser: auth?.currentUser,
                        }), { signOutAfter: true })}
                        className="mt-7 inline-flex min-h-11 items-center justify-center rounded-full bg-cyan-300 px-6 py-3 text-sm font-black uppercase tracking-[0.14em] text-slate-950 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                        {busy === 'enroll'
                            ? t('admin.security.passkey.waiting', {}, 'Waiting for passkey…')
                            : t('admin.security.passkey.enroll', {}, 'Set up admin passkey')}
                    </button>
                ) : null}

                {!loading && state === 'ADMIN_CHALLENGE_REQUIRED' ? (
                    <div className="mt-7 flex flex-wrap gap-3">
                        {status?.actions?.canChallengePasskey ? (
                            <button
                                type="button"
                                disabled={Boolean(busy)}
                                onClick={() => run('verify', () => authApi.verifyAdminPasskey({
                                    firebaseUser: auth?.currentUser,
                                }))}
                                className="inline-flex min-h-11 items-center justify-center rounded-full bg-cyan-300 px-6 py-3 text-sm font-black uppercase tracking-[0.14em] text-slate-950 disabled:cursor-not-allowed disabled:opacity-45"
                            >
                                {busy === 'verify'
                                    ? t('admin.security.passkey.waiting', {}, 'Waiting for passkey…')
                                    : t('admin.security.passkey.verify', {}, 'Verify with passkey')}
                            </button>
                        ) : null}
                        {status?.actions?.canUseDuo ? (
                            <a
                                href={getDuoStepUpUrl(returnTo, { action: 'admin-sensitive' })}
                                className="inline-flex min-h-11 items-center justify-center rounded-full border border-cyan-300/25 bg-cyan-300/10 px-6 py-3 text-sm font-black uppercase tracking-[0.14em] text-cyan-100"
                            >
                                {t('admin.security.duo.verify', {}, 'Verify with Duo')}
                            </a>
                        ) : null}
                    </div>
                ) : null}

                {!loading && state === 'PRIMARY_REAUTH_REQUIRED' ? (
                    <button
                        type="button"
                        onClick={signOut}
                        className="mt-7 inline-flex min-h-11 items-center justify-center rounded-full bg-cyan-300 px-6 py-3 text-sm font-black uppercase tracking-[0.14em] text-slate-950"
                    >
                        {t('admin.security.primaryReauth.action', {}, 'Sign in again')}
                    </button>
                ) : null}

                {error ? (
                    <div role="alert" className="mt-5 rounded-xl border border-rose-300/20 bg-rose-400/10 px-4 py-3 text-sm leading-6 text-rose-100">
                        {error}
                    </div>
                ) : null}

                <div className="mt-7 flex flex-wrap items-center gap-3 border-t border-white/10 pt-5">
                    <button
                        type="button"
                        onClick={refresh}
                        disabled={loading || Boolean(busy)}
                        className="inline-flex min-h-10 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] px-4 py-2 text-xs font-black uppercase tracking-[0.14em] text-slate-200 disabled:opacity-45"
                    >
                        {t('admin.security.retry', {}, 'Retry server check')}
                    </button>
                    <button
                        type="button"
                        onClick={signOut}
                        className="inline-flex min-h-10 items-center justify-center rounded-full border border-white/10 px-4 py-2 text-xs font-black uppercase tracking-[0.14em] text-slate-300"
                    >
                        {t('admin.security.signOut', {}, 'Sign out')}
                    </button>
                    <a href="/" className="px-2 py-2 text-xs font-bold text-cyan-200 hover:text-white">
                        {t('admin.security.returnToStorefront', {}, 'Return to storefront')}
                    </a>
                </div>

                {status?.requestId ? (
                    <p className="mt-5 text-[11px] text-slate-500">
                        {t('admin.security.requestId', {}, 'Request ID:')} {status.requestId}
                    </p>
                ) : null}
            </section>
        </main>
    );
};

export default AdminSecurityCheckpoint;
