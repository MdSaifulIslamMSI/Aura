import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let authApi;
let otpApi;
let mocks;

const buildRuntimeValue = (label = 'value') => `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const loadAuthApi = async () => {
  vi.resetModules();

  mocks = {
    getAuthHeaderMock: vi.fn(),
    ensureCsrfTokenMock: vi.fn(),
    addCsrfTokenToHeadersMock: vi.fn(),
    cacheTokenMock: vi.fn(),
    clearCsrfTokenCacheMock: vi.fn(),
    getTrustedDeviceSessionTokenMock: vi.fn(),
    signTrustedDeviceChallengeMock: vi.fn(),
  };

  vi.doMock('./apiUtils', () => ({
    getAuthHeader: mocks.getAuthHeaderMock,
  }));

  vi.doMock('../csrfTokenManager', () => ({
    ensureCsrfToken: mocks.ensureCsrfTokenMock,
    addCsrfTokenToHeaders: mocks.addCsrfTokenToHeadersMock,
    cacheToken: mocks.cacheTokenMock,
    clearCsrfTokenCache: mocks.clearCsrfTokenCacheMock,
  }));

  vi.doMock('../deviceTrustClient', () => ({
    getTrustedDeviceSessionToken: mocks.getTrustedDeviceSessionTokenMock,
    signTrustedDeviceChallenge: mocks.signTrustedDeviceChallengeMock,
  }));

  ({ authApi, otpApi } = await import('./authApi'));
};

describe('authApi', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', vi.fn());
    await loadAuthApi();
    mocks.getTrustedDeviceSessionTokenMock.mockReturnValue('');
    mocks.signTrustedDeviceChallengeMock.mockResolvedValue({
      method: 'browser_key',
      proofBase64: buildRuntimeValue('sig'),
      publicKeySpkiBase64: '',
      credential: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('./apiUtils');
    vi.doUnmock('../csrfTokenManager');
    vi.doUnmock('../deviceTrustClient');
  });

  it('bootstraps a cookie session through /auth/exchange when /auth/session initially returns 401', async () => {
    const firebaseUser = {
      getIdToken: vi.fn(),
    };
    const csrfToken = 'a'.repeat(64);

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Not authorized, token failed' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'authenticated' }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': csrfToken,
          },
        })
      );

    await expect(authApi.getSession({ firebaseUser })).resolves.toEqual({ status: 'authenticated' });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledTimes(2);
    expect(mocks.getAuthHeaderMock).toHaveBeenNthCalledWith(1, firebaseUser);
    expect(mocks.getAuthHeaderMock).toHaveBeenNthCalledWith(2, firebaseUser, {
      useFirebaseBearer: true,
      forceRefresh: true,
    });
    expect(mocks.clearCsrfTokenCacheMock).toHaveBeenCalledTimes(1);
    expect(mocks.cacheTokenMock).toHaveBeenCalledWith(csrfToken, 'cookie_session');
  });

  it('keeps explicit cookie-session hydration isolated from an ambient Firebase user', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'authenticated' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.getSession({ preferCookieSession: true }))
      .resolves
      .toEqual({ status: 'authenticated' });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(null, {
      useFirebaseBearer: false,
    });
  });

  it('exchanges an admin recovery grant through the existing cookie session', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue(buildRuntimeValue('firebase-token')),
    };
    const grant = buildRuntimeValue('recovery-grant');
    const csrfToken = 'c'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({
      'X-Session-Mode': 'cookie',
    });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        state: 'ADMIN_ENROLLMENT_REQUIRED',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.exchangeAdminRecoveryGrant(grant, { firebaseUser }))
      .resolves
      .toEqual({
        success: true,
        state: 'ADMIN_ENROLLMENT_REQUIRED',
      });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(firebaseUser, {
      useFirebaseBearer: false,
      forceRefresh: false,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenCalledWith({
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(firebaseUser.getIdToken).not.toHaveBeenCalled();
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/admin/security/recovery/exchange');
    expect(requestOptions.method).toBe('POST');
    expect(JSON.parse(requestOptions.body)).toEqual({ grant });
    expect(requestOptions.headers.get('Authorization')).toBeNull();
    expect(requestOptions.headers.get('X-CSRF-Token')).toBe(csrfToken);
  });

  it('does not cache a bearer-scoped admin status token as cookie-session CSRF', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue(buildRuntimeValue('firebase-token')),
    };
    const bearerCsrfToken = 'a'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({
      Authorization: `Bearer ${buildRuntimeValue('firebase-token')}`,
    });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        enabled: true,
        state: 'ADMIN_ENROLLMENT_REQUIRED',
      }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': bearerCsrfToken,
        },
      })
    );

    await expect(authApi.getAdminSecurityStatus({
      firebaseUser,
      useFirebaseBearer: true,
    })).resolves.toEqual({
      enabled: true,
      state: 'ADMIN_ENROLLMENT_REQUIRED',
    });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(firebaseUser, {
      useFirebaseBearer: true,
      forceRefresh: false,
    });
    expect(mocks.cacheTokenMock).not.toHaveBeenCalled();
  });

  it('continues caching admin status CSRF for cookie-session reads', async () => {
    const cookieCsrfToken = 'b'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        enabled: true,
        state: 'ADMIN_CHALLENGE_REQUIRED',
      }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': cookieCsrfToken,
        },
      })
    );

    await expect(authApi.getAdminSecurityStatus()).resolves.toEqual({
      enabled: true,
      state: 'ADMIN_CHALLENGE_REQUIRED',
    });

    expect(mocks.cacheTokenMock).toHaveBeenCalledWith(cookieCsrfToken, 'cookie_session');
  });

  it('uses dedicated fresh CSRF tokens for both admin passkey enrollment writes', async () => {
    const optionsToken = 'c'.repeat(64);
    const verifyToken = 'd'.repeat(64);
    const firebaseUser = {
      getIdToken: vi.fn(),
    };

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock
      .mockResolvedValueOnce(optionsToken)
      .mockResolvedValueOnce(verifyToken);
    mocks.addCsrfTokenToHeadersMock
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': optionsToken,
      })
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': verifyToken,
      });
    mocks.signTrustedDeviceChallengeMock.mockResolvedValueOnce({
      method: 'webauthn',
      proofBase64: '',
      publicKeySpkiBase64: '',
      credential: { id: 'admin-passkey-credential' },
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: { challengeId: 'enrollment-challenge' },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.enrollAdminRecoveryPasskey({ firebaseUser }))
      .resolves
      .toEqual({ success: true });

    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(1, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(2, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][0]).toContain('/admin/security/passkeys/enrollment/options');
    expect(global.fetch.mock.calls[1][0]).toContain('/admin/security/passkeys/enrollment/verify');
  });

  it('uses dedicated fresh CSRF tokens for both admin passkey challenge writes', async () => {
    const optionsToken = 'e'.repeat(64);
    const verifyToken = 'f'.repeat(64);
    const firebaseUser = {
      getIdToken: vi.fn(),
    };

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock
      .mockResolvedValueOnce(optionsToken)
      .mockResolvedValueOnce(verifyToken);
    mocks.addCsrfTokenToHeadersMock
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': optionsToken,
      })
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': verifyToken,
      });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: { challengeId: 'admin-challenge' },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.verifyAdminPasskey({ firebaseUser }))
      .resolves
      .toEqual({ success: true });

    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(1, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(2, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[0][0]).toContain('/admin/security/passkeys/challenge/options');
    expect(global.fetch.mock.calls[1][0]).toContain('/admin/security/passkeys/challenge/verify');
  });

  it('sends auth sync with Firebase bearer only when a Firebase user is present', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'authenticated' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.syncSession('user@example.com', 'Aura User', '+919999999999', { firebaseUser }))
      .resolves
      .toEqual({ status: 'authenticated' });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledTimes(1);
    expect(mocks.getAuthHeaderMock).toHaveBeenNthCalledWith(1, firebaseUser, {
      useFirebaseBearer: true,
    });
    expect(mocks.ensureCsrfTokenMock).not.toHaveBeenCalled();
    expect(mocks.addCsrfTokenToHeadersMock).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [_url, requestOptions] = global.fetch.mock.calls[0];
    const requestBody = JSON.parse(requestOptions.body);
    expect(requestOptions.headers.get('X-Aura-Invisible-Bits')).toBeNull();
    expect(requestBody).toEqual({
      email: 'user@example.com',
      name: 'Aura User',
      phone: '+919999999999',
    });
  });

  it('forwards social avatar and provider identity hints in auth sync payloads', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'authenticated' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await authApi.syncSession('user@example.com', 'Aura User', '', {
      firebaseUser,
      avatar: ' https://cdn.example.com/avatar.jpg ',
      providerIds: ['google.com', ' github.com ', ''],
    });

    const [, requestOptions] = global.fetch.mock.calls[0];
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'user@example.com',
      name: 'Aura User',
      phone: '',
      avatar: 'https://cdn.example.com/avatar.jpg',
      providerIds: ['google.com', 'github.com'],
    });
  });

  it('binds desktop auth sync to the pending native broker request', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('desktop-token'),
    };
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer desktop-token' });
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'authenticated' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await authApi.syncSession('desktop@example.com', 'Desktop User', '', {
      firebaseUser,
      desktopHandoffRequestId: '123e4567-e89b-12d3-a456-426614174000',
    });

    const [, requestOptions] = global.fetch.mock.calls[0];
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'desktop@example.com',
      name: 'Desktop User',
      phone: '',
      desktopHandoffRequestId: '123e4567-e89b-12d3-a456-426614174000',
    });
  });

  it('preflights desktop handoff assurance before minting a one-time token', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      status: 'handoff_ready',
      handoffReady: true,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(authApi.prepareDesktopHandoff({
      firebaseUser,
      requestId: '123e4567-e89b-12d3-a456-426614174000',
    })).resolves.toEqual({
      status: 'handoff_ready',
      handoffReady: true,
    });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(firebaseUser, {
      useFirebaseBearer: true,
    });
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/desktop-handoff/prepare');
    expect(JSON.parse(requestOptions.body)).toEqual({
      requestId: '123e4567-e89b-12d3-a456-426614174000',
    });
  });

  it('creates a desktop handoff token from the token already issued by browser sign-in', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        customToken: 'desktop-custom-token',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.createDesktopHandoffToken({
      firebaseUser,
      requestId: '123e4567-e89b-12d3-a456-426614174000',
    })).resolves.toEqual({
      success: true,
      customToken: 'desktop-custom-token',
    });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(firebaseUser, {
      forceRefresh: true,
      useFirebaseBearer: true,
    });
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/desktop-handoff/custom-token');
    expect(JSON.parse(requestOptions.body)).toEqual({
      requestId: '123e4567-e89b-12d3-a456-426614174000',
    });
  });

  it('creates a desktop handoff token from an explicit cookie session without ambient Firebase auth', async () => {
    const csrfToken = 'd'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Trusted-Device-Session': 'trusted-session' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Trusted-Device-Session': 'trusted-session',
      'X-CSRF-Token': csrfToken,
    });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        customToken: 'duo-session-desktop-token',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.createDesktopHandoffToken({
      preferCookieSession: true,
      requestId: '123e4567-e89b-12d3-a456-426614174000',
    })).resolves.toEqual({
      success: true,
      customToken: 'duo-session-desktop-token',
    });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith({}, {
      forceRefresh: false,
      useFirebaseBearer: false,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenCalledWith({
      authToken: '',
      owner: 'cookie_session',
      forceFresh: false,
    });
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/desktop-handoff/custom-token');
    expect(requestOptions.credentials).toBe('include');
    expect(requestOptions.headers.get('X-Trusted-Device-Session')).toBe('trusted-session');
  });

  it('generates backup recovery codes through a fresh CSRF-protected session write', async () => {
    const csrfToken = 'b'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, recoveryCodes: ['ABCD-EFGH-IJKL-MNOP'] }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.generateRecoveryCodes())
      .resolves
      .toEqual({ success: true, recoveryCodes: ['ABCD-EFGH-IJKL-MNOP'] });

    expect(mocks.ensureCsrfTokenMock).toHaveBeenCalledWith({
      authToken: '',
      owner: 'cookie_session',
      forceFresh: false,
    });
    expect(mocks.addCsrfTokenToHeadersMock).toHaveBeenCalledWith(
      { 'X-Session-Mode': 'cookie' },
      'POST',
      csrfToken
    );
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/recovery-codes');
    expect(requestOptions.headers.get('X-CSRF-Token')).toBe(csrfToken);
    expect(JSON.parse(requestOptions.body)).toEqual({});
  });

  it('starts TOTP MFA setup through a protected auth write', async () => {
    const csrfToken = 'c'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({
        success: true,
        manualKey: 'JBSWY3DPEHPK3PXP',
        qrCodeDataUrl: 'data:image/png;base64,qr',
      }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.setupTotp()).resolves.toMatchObject({
      success: true,
      manualKey: 'JBSWY3DPEHPK3PXP',
    });

    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/mfa/totp/setup');
    expect(requestOptions.headers.get('X-CSRF-Token')).toBe(csrfToken);
    expect(JSON.parse(requestOptions.body)).toEqual({});
  });

  it('registers an MFA passkey by signing the server challenge locally', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };
    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' })
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    mocks.signTrustedDeviceChallengeMock.mockResolvedValueOnce({
      method: 'webauthn',
      proofBase64: '',
      publicKeySpkiBase64: '',
      credential: { id: 'credential-1' },
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: {
            token: 'challenge-token',
            challenge: 'challenge-bytes',
            mode: 'enroll',
            availableMethods: ['webauthn'],
          },
        }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          status: 'authenticated',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.registerMfaPasskey({ firebaseUser })).resolves.toMatchObject({
      success: true,
      status: 'authenticated',
    });

    expect(mocks.signTrustedDeviceChallengeMock).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'challenge-token' }),
      { preferredMethod: 'webauthn' }
    );
    const [verifyUrl, verifyOptions] = global.fetch.mock.calls[1];
    expect(verifyUrl).toContain('/auth/mfa/passkey/register/verify');
    expect(JSON.parse(verifyOptions.body)).toMatchObject({
      token: 'challenge-token',
      challengeToken: 'challenge-token',
      method: 'webauthn',
      credential: { id: 'credential-1' },
    });
  });

  it('renames a trusted device with a CSRF-protected PATCH request', async () => {
    const csrfToken = 'r'.repeat(64);
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(authApi.renameTrustedDevice({
      deviceId: 'device-public-1',
      label: 'Work laptop',
    })).resolves.toMatchObject({ success: true });

    expect(mocks.addCsrfTokenToHeadersMock).toHaveBeenCalledWith(
      expect.any(Object),
      'PATCH',
      csrfToken
    );
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/mfa/trusted-devices/device-public-1');
    expect(requestOptions.method).toBe('PATCH');
    expect(JSON.parse(requestOptions.body)).toEqual({ label: 'Work laptop' });
  });

  it('revokes one trusted device or all other devices through explicit endpoints', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        revokedDeviceIds: ['device-public-1'],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        revokedDeviceIds: ['device-public-2'],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    await authApi.revokeTrustedDevice({ deviceId: 'device-public-1' }, { firebaseUser });
    await authApi.revokeOtherTrustedDevices({ firebaseUser });

    expect(global.fetch.mock.calls[0][0]).toContain('/auth/mfa/trusted-devices/device-public-1/revoke');
    expect(global.fetch.mock.calls[0][1].method).toBe('POST');
    expect(global.fetch.mock.calls[1][0]).toContain('/auth/mfa/trusted-devices/revoke-others');
    expect(global.fetch.mock.calls[1][1].method).toBe('POST');
  });

  it('lists and revokes account sessions through explicit endpoints', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    const sessionId = 'a'.repeat(43);
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        data: [{ id: sessionId, current: true, client: 'Chrome', os: 'Windows' }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        status: 'session_revoked',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        status: 'other_sessions_revoked',
        revoked: 1,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    await expect(authApi.getAccountSessions({ firebaseUser })).resolves.toMatchObject({
      data: [{ id: sessionId, current: true }],
    });
    await authApi.revokeAccountSession({ sessionId }, { firebaseUser });
    await authApi.revokeOtherAccountSessions({ firebaseUser });

    expect(global.fetch.mock.calls[0][0]).toContain('/account/sessions');
    expect(global.fetch.mock.calls[0][1].method).toBe('GET');
    expect(global.fetch.mock.calls[1][0]).toContain(`/account/sessions/${sessionId}`);
    expect(global.fetch.mock.calls[1][1].method).toBe('DELETE');
    expect(global.fetch.mock.calls[2][0]).toContain('/account/sessions/revoke-others');
    expect(global.fetch.mock.calls[2][1].method).toBe('POST');
  });

  it('loads customer-safe security activity and revokes every account session explicitly', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        version: 1,
        activity: [{ type: 'sign_in', outcome: 'success' }],
        pagination: { hasMore: true, nextCursor: 'next.cursor' },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        status: 'all_sessions_revoked',
        revoked: 2,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));

    await expect(authApi.getAccountSecurityActivity(
      { cursor: 'current.cursor', limit: 20 },
      { firebaseUser },
    )).resolves.toMatchObject({
      activity: [{ type: 'sign_in' }],
      pagination: { hasMore: true },
    });
    await authApi.revokeAllAccountSessions({ firebaseUser });

    expect(global.fetch.mock.calls[0][0]).toContain(
      '/account/security-activity?limit=20&cursor=current.cursor',
    );
    expect(global.fetch.mock.calls[0][1].method).toBe('GET');
    expect(global.fetch.mock.calls[1][0]).toContain('/account/sessions/revoke-all');
    expect(global.fetch.mock.calls[1][1].method).toBe('POST');
  });

  it('loads the owner-scoped account marketplace hub', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      contractVersion: 1,
      savedItems: { count: 1, items: [{ productId: 9 }] },
      reviews: { count: 0, items: [] },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(authApi.getAccountMarketplace({ firebaseUser })).resolves.toMatchObject({
      contractVersion: 1,
      savedItems: { count: 1 },
    });

    expect(global.fetch.mock.calls[0][0]).toContain('/account/marketplace');
    expect(global.fetch.mock.calls[0][1].method).toBe('GET');
  });

  it('uses fresh authenticated idempotent privacy lifecycle endpoints', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        enabled: true,
        policyVersion: 'policy-2026-07',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        request: { id: '507f1f77bcf86cd799439299', type: 'export', status: 'queued' },
      }), { status: 202, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        request: { id: '507f1f77bcf86cd799439298', type: 'deletion', status: 'awaiting_grace' },
      }), { status: 202, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        request: { id: '507f1f77bcf86cd799439298', type: 'deletion', status: 'cancelled' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await authApi.getAccountPrivacyCapabilities({ firebaseUser });
    await authApi.requestAccountExport({
      idempotencyKey: 'export-request-0001',
    }, { firebaseUser });
    await authApi.requestAccountDeletion({
      confirmation: 'DELETE MY ACCOUNT',
      idempotencyKey: 'deletion-request-0001',
    }, { firebaseUser });
    await authApi.cancelAccountDeletion({
      requestId: '507f1f77bcf86cd799439298',
    }, { firebaseUser });

    expect(global.fetch.mock.calls[0][0]).toContain('/account/privacy/capabilities');
    expect(global.fetch.mock.calls[1][0]).toContain('/account/privacy/exports');
    expect(global.fetch.mock.calls[1][1].headers.get('Idempotency-Key')).toBe('export-request-0001');
    expect(global.fetch.mock.calls[2][0]).toContain('/account/privacy/deletion-requests');
    expect(global.fetch.mock.calls[2][1].headers.get('Idempotency-Key')).toBe('deletion-request-0001');
    expect(global.fetch.mock.calls[3][1].method).toBe('DELETE');
  });

  it('uses explicit signed avatar intent, upload, and finalize endpoints', async () => {
    const firebaseUser = { getIdToken: vi.fn().mockResolvedValue('fresh-token') };
    mocks.getAuthHeaderMock.mockResolvedValue({ Authorization: 'Bearer fresh-token' });
    global.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        uploadToken: 'upload-token',
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        finalizeToken: 'finalize-token',
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        success: true,
        avatar: '/uploads/avatars/normalized.webp',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const intent = await authApi.createAvatarUploadIntent({
      fileName: 'portrait.png',
      mimeType: 'image/png',
      sizeBytes: 1024,
    }, { firebaseUser });
    const uploaded = await authApi.uploadAvatarMedia({
      uploadToken: intent.uploadToken,
      fileName: 'portrait.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,AAAA',
    }, { firebaseUser });
    await expect(authApi.finalizeAvatarMedia({
      finalizeToken: uploaded.finalizeToken,
    }, { firebaseUser })).resolves.toMatchObject({
      avatar: '/uploads/avatars/normalized.webp',
    });

    expect(global.fetch.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
      expect.stringContaining('/account/avatar/upload-intents'),
      expect.stringContaining('/account/avatar/uploads'),
      expect.stringContaining('/account/avatar/finalize'),
    ]));
    expect(global.fetch.mock.calls.every(([, options]) => options.method === 'POST')).toBe(true);
  });

  it('rejects malformed account-session aliases before making a request', async () => {
    await expect(authApi.revokeAccountSession({ sessionId: 'raw-session-id' }))
      .rejects
      .toThrow('A valid account session identifier is required.');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('builds a Duo login redirect URL with a safe return path', async () => {
    expect(authApi.getDuoLoginUrl('/profile?tab=security')).toContain('/api/auth/duo/start?returnTo=%2Fprofile%3Ftab%3Dsecurity');
    expect(authApi.getDuoLoginUrl('/desktop-login?desktopAuthRequest=req-1&desktopAuthSecret=secret-1#bridge')).toContain('/api/auth/duo/start?returnTo=%2Fdesktop-login%3FdesktopAuthRequest%3Dreq-1%26desktopAuthSecret%3Dsecret-1%23bridge');
    expect(authApi.getDuoLoginUrl('/profile', { loginHint: 'Member@Example.COM' })).not.toContain('loginHint=');
    expect(authApi.getDuoLoginUrl('https://evil.example/steal')).toContain('/api/auth/duo/start?returnTo=%2F');
  });

  it('builds a Duo step-up redirect URL with a safe return path and action', async () => {
    expect(authApi.getDuoStepUpUrl('/admin/aws-control', { action: 'admin-sensitive' }))
      .toContain('/api/auth/duo/step-up?returnTo=%2Fadmin%2Faws-control&action=admin-sensitive');
    expect(authApi.getDuoStepUpUrl('/admin/aws-control', { action: 'ADMIN-SENSITIVE' }))
      .toContain('action=admin-sensitive');
    expect(authApi.getDuoStepUpUrl('/admin/aws-control', { action: 'bad action' }))
      .not.toContain('bad+action');
    expect(authApi.getDuoStepUpUrl('https://evil.example/steal', { action: 'admin-sensitive' }))
      .toContain('/api/auth/duo/step-up?returnTo=%2F&action=admin-sensitive');
  });

  it('builds an enterprise OIDC login redirect URL with a safe return path', async () => {
    expect(authApi.getEnterpriseLoginUrl('/admin/dashboard?tab=users')).toContain('/api/auth/enterprise/start?returnTo=%2Fadmin%2Fdashboard%3Ftab%3Dusers');
    expect(authApi.getEnterpriseLoginUrl('/profile', { loginHint: 'Admin@Example.COM' })).toContain('loginHint=admin%40example.com');
    expect(authApi.getEnterpriseLoginUrl('https://evil.example/steal')).toContain('/api/auth/enterprise/start?returnTo=%2F');
  });

  it('refreshes and retries CSRF-protected writes when the server reports an expired token', async () => {
    const expiredToken = 'e'.repeat(64);
    const freshToken = 'f'.repeat(64);

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock
      .mockResolvedValueOnce(expiredToken)
      .mockResolvedValueOnce(freshToken);
    mocks.addCsrfTokenToHeadersMock
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': expiredToken,
      })
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': freshToken,
      });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          code: 'CSRF_TOKEN_EXPIRED',
          message: 'CSRF token expired',
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, recoveryCodes: ['ABCD-EFGH-IJKL-MNOP'] }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.generateRecoveryCodes())
      .resolves
      .toEqual({ success: true, recoveryCodes: ['ABCD-EFGH-IJKL-MNOP'] });

    expect(mocks.clearCsrfTokenCacheMock).toHaveBeenCalledTimes(1);
    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(2, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [, retryOptions] = global.fetch.mock.calls[1];
    expect(retryOptions.headers.get('X-CSRF-Token')).toBe(freshToken);
  });

  it('verifies backup recovery codes through the public recovery endpoint', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({});

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, flowToken: buildRuntimeValue('flow') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.verifyRecoveryCode('user@example.com', 'ABCD-EFGH-IJKL-MNOP'))
      .resolves
      .toMatchObject({ success: true, flowToken: expect.any(String) });

    expect(mocks.ensureCsrfTokenMock).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/recovery-codes/verify');
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'user@example.com',
      code: 'ABCD-EFGH-IJKL-MNOP',
    });
  });

  it('passes a Turnstile token to public recovery verification when provided', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({});

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, flowToken: buildRuntimeValue('flow') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.verifyRecoveryCode('user@example.com', 'ABCD-EFGH-IJKL-MNOP', {
      turnstileToken: 'browser-turnstile-token',
    }))
      .resolves
      .toMatchObject({ success: true, flowToken: expect.any(String) });

    const [_url, requestOptions] = global.fetch.mock.calls[0];
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'user@example.com',
      code: 'ABCD-EFGH-IJKL-MNOP',
      turnstileToken: 'browser-turnstile-token',
    });
  });

  it('verifies trusted-device challenges through Firebase bearer auth by default when signed in', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const challengeToken = buildRuntimeValue('challenge-ref');
    const proofBase64 = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, deviceSessionToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.verifyDeviceChallenge(
      challengeToken,
      {
        method: 'browser_key',
        proofBase64,
        publicKeySpkiBase64,
      },
      '',
      { firebaseUser }
    )).resolves.toEqual({ success: true, deviceSessionToken });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledTimes(1);
    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith(firebaseUser, {
      useFirebaseBearer: true,
    });
    expect(mocks.ensureCsrfTokenMock).not.toHaveBeenCalled();
    expect(mocks.addCsrfTokenToHeadersMock).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/verify-device');
    expect(requestOptions.headers.get('Authorization')).toBe('Bearer fresh-token');
    expect(requestOptions.headers.get('X-CSRF-Token')).toBeNull();
    expect(JSON.parse(requestOptions.body)).not.toHaveProperty('desktopHandoffTarget');
  });

  it('marks only an explicit desktop target challenge as handoff-scoped', async () => {
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('desktop-handoff-token'),
    };
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ Authorization: 'Bearer desktop-handoff-token' });
    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, status: 'authenticated' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await authApi.verifyDeviceChallenge(
      'desktop-target-challenge',
      {
        method: 'browser_key',
        proofBase64: 'desktop-target-proof',
        publicKeySpkiBase64: 'desktop-target-key',
      },
      '',
      { firebaseUser, desktopHandoffTarget: true }
    );

    const [, requestOptions] = global.fetch.mock.calls[0];
    expect(JSON.parse(requestOptions.body)).toMatchObject({
      token: 'desktop-target-challenge',
      desktopHandoffTarget: true,
    });
  });

  it('keeps trusted-device cookie verification available when no Firebase user is present', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const challengeToken = buildRuntimeValue('challenge-ref');
    const proofBase64 = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');
    const csrfToken = 'c'.repeat(64);

    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, deviceSessionToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.verifyDeviceChallenge(
      challengeToken,
      {
        method: 'browser_key',
        proofBase64,
        publicKeySpkiBase64,
      }
    )).resolves.toEqual({ success: true, deviceSessionToken });

    expect(mocks.getAuthHeaderMock).toHaveBeenCalledWith({}, {
      useFirebaseBearer: false,
      forceRefresh: false,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenCalledWith({
      authToken: '',
      owner: 'cookie_session',
      forceFresh: false,
    });
    expect(mocks.addCsrfTokenToHeadersMock).toHaveBeenCalledWith(
      { 'X-Session-Mode': 'cookie' },
      'POST',
      csrfToken
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to Firebase bearer auth when trusted-device cookie session is missing', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const challengeToken = buildRuntimeValue('challenge-ref');
    const proofBase64 = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };
    const csrfError = Object.assign(new Error('HTTP 401: Not authorized, no session'), {
      status: 401,
      data: { message: 'Not authorized, no session' },
    });

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    mocks.ensureCsrfTokenMock.mockRejectedValueOnce(csrfError);

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, deviceSessionToken }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(authApi.verifyDeviceChallenge(
      challengeToken,
      {
        method: 'browser_key',
        proofBase64,
        publicKeySpkiBase64,
      },
      '',
      { firebaseUser, preferCookieSession: true }
    )).resolves.toEqual({ success: true, deviceSessionToken });

    expect(mocks.getAuthHeaderMock).toHaveBeenNthCalledWith(1, firebaseUser, {
      useFirebaseBearer: false,
      forceRefresh: false,
    });
    expect(mocks.getAuthHeaderMock).toHaveBeenNthCalledWith(2, firebaseUser, {
      useFirebaseBearer: true,
    });
    expect(mocks.ensureCsrfTokenMock).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/auth/verify-device');
    expect(requestOptions.headers.get('Authorization')).toBe('Bearer fresh-token');
    expect(requestOptions.headers.get('X-CSRF-Token')).toBeNull();
  });

  it('falls back to Firebase bearer auth when cookie verification keeps rejecting CSRF', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const challengeToken = buildRuntimeValue('challenge-ref');
    const proofBase64 = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');
    const staleToken = 'e'.repeat(64);
    const freshToken = 'f'.repeat(64);
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    mocks.ensureCsrfTokenMock
      .mockResolvedValueOnce(staleToken)
      .mockResolvedValueOnce(freshToken);
    mocks.addCsrfTokenToHeadersMock
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': staleToken,
      })
      .mockReturnValueOnce({
        'X-Session-Mode': 'cookie',
        'X-CSRF-Token': freshToken,
      });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          code: 'CSRF_TOKEN_INVALID',
          message: 'CSRF token is invalid or expired',
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          code: 'CSRF_TOKEN_INVALID',
          message: 'CSRF token is invalid or expired',
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, deviceSessionToken }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.verifyDeviceChallenge(
      challengeToken,
      {
        method: 'browser_key',
        proofBase64,
        publicKeySpkiBase64,
      },
      '',
      { firebaseUser, preferCookieSession: true }
    )).resolves.toEqual({ success: true, deviceSessionToken });

    expect(mocks.clearCsrfTokenCacheMock).toHaveBeenCalledTimes(1);
    expect(mocks.ensureCsrfTokenMock).toHaveBeenNthCalledWith(2, {
      authToken: '',
      owner: 'cookie_session',
      forceFresh: true,
    });
    expect(global.fetch).toHaveBeenCalledTimes(3);
    const [, bearerOptions] = global.fetch.mock.calls[2];
    expect(bearerOptions.headers.get('Authorization')).toBe('Bearer fresh-token');
    expect(bearerOptions.headers.get('X-CSRF-Token')).toBeNull();
  });

  it('falls back to Firebase bearer auth when cookie verification hits a challenge binding mismatch', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const challengeToken = buildRuntimeValue('challenge-ref');
    const proofBase64 = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');
    const csrfToken = 'd'.repeat(64);
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Session-Mode': 'cookie' })
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    mocks.ensureCsrfTokenMock.mockResolvedValueOnce(csrfToken);
    mocks.addCsrfTokenToHeadersMock.mockReturnValueOnce({
      'X-Session-Mode': 'cookie',
      'X-CSRF-Token': csrfToken,
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          message: 'Trusted device verification failed: Device challenge session binding mismatch',
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, deviceSessionToken }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.verifyDeviceChallenge(
      challengeToken,
      {
        method: 'browser_key',
        proofBase64,
        publicKeySpkiBase64,
      },
      '',
      { firebaseUser, preferCookieSession: true }
    )).resolves.toEqual({ success: true, deviceSessionToken });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [, retryOptions] = global.fetch.mock.calls[1];
    expect(retryOptions.headers.get('Authorization')).toBe('Bearer fresh-token');
    expect(retryOptions.headers.get('X-CSRF-Token')).toBeNull();
  });

  it('adds a fresh trusted-device bootstrap proof to sensitive OTP requests', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const bootstrapToken = buildRuntimeValue('bootstrap-ref');
    const challengeValue = buildRuntimeValue('challenge-ref');
    const bootstrapProof = buildRuntimeValue('sig-ref');
    const publicKeySpkiBase64 = buildRuntimeValue('key-ref');

    mocks.getTrustedDeviceSessionTokenMock.mockReturnValue(deviceSessionToken);
    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Aura-Device-Id': 'device-123', 'X-Aura-Device-Session': deviceSessionToken })
      .mockResolvedValueOnce({ 'X-Aura-Device-Id': 'device-123', 'X-Aura-Device-Session': deviceSessionToken });
    mocks.signTrustedDeviceChallengeMock.mockResolvedValueOnce({
      method: 'browser_key',
      proofBase64: bootstrapProof,
      publicKeySpkiBase64,
      credential: null,
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: {
            token: bootstrapToken,
            challenge: challengeValue,
            mode: 'assert',
            deviceId: 'device-123',
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(otpApi.sendOtp('user@example.com', '+919999999999', 'forgot-password'))
      .resolves
      .toEqual({ success: true });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.signTrustedDeviceChallengeMock).toHaveBeenCalledWith(expect.objectContaining({
      token: bootstrapToken,
      challenge: challengeValue,
    }));
    const [_url, requestOptions] = global.fetch.mock.calls[1];
    const requestBody = JSON.parse(requestOptions.body);
    expect(requestBody.trustedDeviceChallenge).toEqual({
      token: bootstrapToken,
      method: 'browser_key',
      proof: bootstrapProof,
      publicKeySpkiBase64,
      credential: null,
    });
  });

  it('passes a Turnstile token to bootstrap and OTP send requests when provided', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const bootstrapToken = buildRuntimeValue('bootstrap-ref');
    const challengeValue = buildRuntimeValue('challenge-ref');
    const bootstrapProof = buildRuntimeValue('sig-ref');

    mocks.getTrustedDeviceSessionTokenMock.mockReturnValue(deviceSessionToken);
    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Aura-Device-Session': deviceSessionToken })
      .mockResolvedValueOnce({ 'X-Aura-Device-Session': deviceSessionToken });
    mocks.signTrustedDeviceChallengeMock.mockResolvedValueOnce({
      method: 'browser_key',
      proofBase64: bootstrapProof,
      publicKeySpkiBase64: '',
      credential: null,
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: {
            token: bootstrapToken,
            challenge: challengeValue,
            mode: 'assert',
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(otpApi.sendOtp('user@example.com', '+919999999999', 'forgot-password', {
      turnstileToken: 'browser-turnstile-token',
    }))
      .resolves
      .toEqual({ success: true });

    const [, bootstrapOptions] = global.fetch.mock.calls[0];
    const [, otpOptions] = global.fetch.mock.calls[1];
    expect(JSON.parse(bootstrapOptions.body)).toMatchObject({
      scope: 'otp-send:forgot-password',
      turnstileToken: 'browser-turnstile-token',
    });
    expect(JSON.parse(otpOptions.body)).toMatchObject({
      email: 'user@example.com',
      phone: '+919999999999',
      purpose: 'forgot-password',
      turnstileToken: 'browser-turnstile-token',
      trustedDeviceChallenge: expect.objectContaining({ token: bootstrapToken }),
    });
  });

  it('aborts and throws immediately if the proof-of-work challenge endpoint returns 429', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({});

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Too many requests' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(otpApi.sendOtp('user@example.com', '+919999999999', 'forgot-password', {
      enablePowChallenge: true,
    })).rejects.toThrow();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/otp/challenge');
    expect(url).not.toContain('?');
    expect(requestOptions.method).toBe('POST');
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'user@example.com',
      phone: '+919999999999',
    });
  });

  it('aborts and throws immediately if the proof-of-work challenge endpoint returns 503', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({});

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Challenge service unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(otpApi.sendOtp('user@example.com', '+919999999999', 'forgot-password', {
      enablePowChallenge: true,
    })).rejects.toThrow();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, requestOptions] = global.fetch.mock.calls[0];
    expect(url).toContain('/otp/challenge');
    expect(url).not.toContain('?');
    expect(requestOptions.method).toBe('POST');
    expect(JSON.parse(requestOptions.body)).toEqual({
      email: 'user@example.com',
      phone: '+919999999999',
    });
  });

  it('passes a Turnstile token to OTP verification when provided', async () => {
    mocks.getAuthHeaderMock.mockResolvedValueOnce({});

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, flowToken: buildRuntimeValue('flow-ref') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(otpApi.verifyOtp('+919999999999', '123456', 'forgot-password', {
      email: 'user@example.com',
      turnstileToken: 'browser-turnstile-token',
    })).resolves.toMatchObject({ success: true });

    const [, requestOptions] = global.fetch.mock.calls[0];
    expect(JSON.parse(requestOptions.body)).toMatchObject({
      phone: '+919999999999',
      otp: '123456',
      purpose: 'forgot-password',
      email: 'user@example.com',
      turnstileToken: 'browser-turnstile-token',
    });
  });

  it('passes a Turnstile token to bootstrap device challenge during phone-factor recovery completion', async () => {
    const deviceSessionToken = buildRuntimeValue('session-ref');
    const bootstrapToken = buildRuntimeValue('bootstrap-ref');
    const challengeValue = buildRuntimeValue('challenge-ref');
    const bootstrapProof = buildRuntimeValue('sig-ref');
    const firebaseUser = {
      getIdToken: vi.fn().mockResolvedValue('fresh-token'),
    };

    mocks.getTrustedDeviceSessionTokenMock.mockReturnValue(deviceSessionToken);
    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({ 'X-Aura-Device-Session': deviceSessionToken })
      .mockResolvedValueOnce({ Authorization: 'Bearer fresh-token' });
    mocks.signTrustedDeviceChallengeMock.mockResolvedValueOnce({
      method: 'browser_key',
      proofBase64: bootstrapProof,
      publicKeySpkiBase64: '',
      credential: null,
    });

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          success: true,
          deviceChallenge: {
            token: bootstrapToken,
            challenge: challengeValue,
            mode: 'assert',
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, flowToken: buildRuntimeValue('flow-ref') }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(authApi.completePhoneFactorVerification(
      'forgot-password',
      'user@example.com',
      '+919999999999',
      {
        firebaseUser,
        turnstileToken: 'browser-turnstile-token',
      }
    )).resolves.toMatchObject({ success: true });

    const [, bootstrapOptions] = global.fetch.mock.calls[0];
    const [, completionOptions] = global.fetch.mock.calls[1];
    expect(JSON.parse(bootstrapOptions.body)).toMatchObject({
      scope: 'phone-factor:forgot-password',
      email: 'user@example.com',
      phone: '+919999999999',
      turnstileToken: 'browser-turnstile-token',
    });
    expect(JSON.parse(completionOptions.body)).toMatchObject({
      purpose: 'forgot-password',
      email: 'user@example.com',
      phone: '+919999999999',
      trustedDeviceChallenge: expect.objectContaining({ token: bootstrapToken }),
    });
  });

  it('sends reset-password requests with the server-issued recovery flow token', async () => {
    const flowToken = buildRuntimeValue('flow-ref');
    mocks.getAuthHeaderMock.mockResolvedValueOnce({ 'X-Aura-Device-Id': 'device-123' });

    global.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(otpApi.resetPassword({
      flowToken,
      password: ['Test', 'Pass', '1!', 'Ok'].join(''),
    }))
      .resolves
      .toEqual({ success: true });

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.getAuthHeaderMock).toHaveBeenCalledTimes(1);
    const [_url, requestOptions] = global.fetch.mock.calls[0];
    const requestBody = JSON.parse(requestOptions.body);
    expect(requestOptions.headers.get('X-Aura-Device-Id')).toBe('device-123');
    expect(requestBody).toEqual({
      flowToken,
      password: ['Test', 'Pass', '1!', 'Ok'].join(''),
    });
  });

  it('passes a Turnstile token to reset-password and check-user requests when provided', async () => {
    const flowToken = buildRuntimeValue('flow-ref');
    mocks.getAuthHeaderMock
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    global.fetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ exists: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(otpApi.resetPassword({
      flowToken,
      password: 'Orbital!59Qa',
      turnstileToken: 'browser-turnstile-token',
    })).resolves.toEqual({ success: true });
    await expect(otpApi.checkUserExists('+919999999999', 'user@example.com', {
      turnstileToken: 'browser-turnstile-token',
    })).resolves.toEqual({ exists: true });

    const [, resetOptions] = global.fetch.mock.calls[0];
    const [, checkUserOptions] = global.fetch.mock.calls[1];
    expect(JSON.parse(resetOptions.body)).toMatchObject({
      flowToken,
      password: 'Orbital!59Qa',
      turnstileToken: 'browser-turnstile-token',
    });
    expect(JSON.parse(checkUserOptions.body)).toEqual({
      phone: '+919999999999',
      email: 'user@example.com',
      turnstileToken: 'browser-turnstile-token',
    });
  });
});
