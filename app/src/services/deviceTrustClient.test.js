import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalLocation = window.location;
const originalCrypto = window.crypto;
const originalIndexedDb = window.indexedDB;
const originalPublicKeyCredential = window.PublicKeyCredential;
const originalSecureContext = window.isSecureContext;
const originalCredentials = window.navigator.credentials;
const originalUserAgent = window.navigator.userAgent;
const originalAuraDesktop = window.auraDesktop;
const originalCapacitor = window.Capacitor;
const originalPersistTrustedDeviceSession = process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION;

const createAsyncRequest = (executor) => {
  const request = {
    error: null,
    result: undefined,
    onerror: null,
    onsuccess: null,
    onupgradeneeded: null,
  };

  queueMicrotask(() => {
    try {
      request.result = executor();
      request.onsuccess?.();
    } catch (error) {
      request.error = error;
      request.onerror?.();
    }
  });

  return request;
};

const createIndexedDbMock = () => {
  const records = new Map();
  const db = {
    objectStoreNames: {
      contains: () => true,
    },
    createObjectStore: vi.fn(),
    transaction: () => ({
      objectStore: () => ({
        get: (deviceId) => createAsyncRequest(() => records.get(deviceId) || null),
        put: (record) => createAsyncRequest(() => {
          records.set(record.deviceId, record);
          return record;
        }),
        delete: (deviceId) => createAsyncRequest(() => {
          records.delete(deviceId);
          return undefined;
        }),
      }),
    }),
  };

  return {
    records,
    indexedDB: {
      open: () => {
        const request = {
          error: null,
          result: db,
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
        };

        queueMicrotask(() => {
          request.onupgradeneeded?.();
          request.onsuccess?.();
        });

        return request;
      },
    },
  };
};

const setRuntimeHost = ({ hostname, host = hostname, protocol = 'https:', origin = `${protocol}//${host}` }) => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      hostname,
      host,
      protocol,
      origin,
    },
  });
};

const loadDeviceTrustModule = async () => {
  vi.resetModules();
  return import('./deviceTrustClient');
};

const setUserAgent = (userAgent = originalUserAgent) => {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  });
};

const setDesktopBridge = (value = undefined) => {
  Object.defineProperty(window, 'auraDesktop', {
    configurable: true,
    value,
  });
};

const setCapacitorBridge = (value = undefined) => {
  Object.defineProperty(window, 'Capacitor', {
    configurable: true,
    value,
  });
};

describe('deviceTrustClient', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    delete process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION;
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: originalLocation,
    });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: originalCrypto,
    });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: originalIndexedDb,
    });
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: originalPublicKeyCredential,
    });
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: originalSecureContext,
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: originalCredentials,
    });
    setUserAgent();
    setDesktopBridge(originalAuraDesktop);
    setCapacitorBridge(originalCapacitor);
    if (originalPersistTrustedDeviceSession === undefined) {
      delete process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION;
    } else {
      process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION = originalPersistTrustedDeviceSession;
    }
  });

  it('marks 127.0.0.1 as a browser-key-only trusted-device host', async () => {
    const { indexedDB } = createIndexedDbMock();

    setRuntimeHost({ hostname: '127.0.0.1', host: '127.0.0.1:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-127',
        subtle: {
          generateKey: vi.fn(),
          exportKey: vi.fn(),
          sign: vi.fn(),
        },
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(),
        get: vi.fn(),
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceSupportProfile()).toMatchObject({
      webauthn: true,
      browserKeyFallback: true,
      runtimeHost: '127.0.0.1',
      webauthnHostEligible: false,
      localIpHost: true,
    });
  });

  it('does not advertise a production-RP passkey ceremony inside the desktop loopback renderer', async () => {
    const { indexedDB } = createIndexedDbMock();
    const createCredential = vi.fn();

    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47832',
      protocol: 'http:',
      origin: 'http://localhost:47832',
    });
    setDesktopBridge({ isDesktop: true });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'desktop-loopback-device',
        subtle: {
          generateKey: vi.fn(),
          exportKey: vi.fn(),
          sign: vi.fn(),
        },
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: { create: createCredential, get: vi.fn() },
    });

    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceSupportProfile()).toMatchObject({
      webauthn: false,
      browserKeyFallback: true,
      runtimeHost: 'localhost',
      webauthnHostEligible: false,
    });
    await expect(deviceTrustClient.signTrustedDeviceChallenge({
      mode: 'enroll',
      availableMethods: ['webauthn', 'browser_key'],
      webauthn: { registrationOptions: { challenge: 'AQ', user: { id: 'AQ' } } },
    }, { preferredMethod: 'webauthn' })).rejects.toThrow(/hosted HTTPS origin/i);
    expect(createCredential).not.toHaveBeenCalled();
  });

  it('falls back to a browser key when WebAuthn fails with an RP-ID host mismatch', async () => {
    const indexedDbMock = createIndexedDbMock();
    const createCredentialMock = vi.fn().mockRejectedValue(Object.assign(
      new Error('The relying party ID is not a registrable domain suffix of, nor equal to the current domain. Subsequently, an attempt to fetch the .well-known/webauthn resource of the claimed RP ID failed.'),
      { name: 'SecurityError' },
    ));
    const subtleMocks = {
      generateKey: vi.fn().mockResolvedValue({
        privateKey: { kind: 'private-key' },
        publicKey: { kind: 'public-key' },
      }),
      exportKey: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
      sign: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    };

    setRuntimeHost({ hostname: '127.0.0.1', host: '127.0.0.1:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDbMock.indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-fallback',
        subtle: subtleMocks,
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: createCredentialMock,
        get: vi.fn(),
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();
    const result = await deviceTrustClient.signTrustedDeviceChallenge({
      availableMethods: ['webauthn', 'browser_key'],
      challenge: 'fallback-challenge',
      mode: 'enroll',
      webauthn: {
        registrationOptions: {
          challenge: 'ZmFsbGJhY2staWQ',
          user: {
            id: 'dXNlci1pZA',
            name: 'member@example.com',
            displayName: 'Member',
          },
          rp: {
            id: 'app.example.com',
            name: 'Aura Trusted Device',
          },
        },
      },
    });

    expect(createCredentialMock).toHaveBeenCalledTimes(1);
    expect(subtleMocks.generateKey).toHaveBeenCalledTimes(1);
    expect(subtleMocks.sign).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      method: 'browser_key',
      deviceId: expect.stringContaining('aura_'),
      publicKeySpkiBase64: expect.any(String),
      proofBase64: expect.any(String),
    });
  });

  it('allows explicitly choosing the RSA-PSS browser-key path when both methods are offered', async () => {
    const indexedDbMock = createIndexedDbMock();
    const subtleMocks = {
      generateKey: vi.fn().mockResolvedValue({
        privateKey: { kind: 'private-key' },
        publicKey: { kind: 'public-key' },
      }),
      exportKey: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
      sign: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    };
    const createCredentialMock = vi.fn();

    setRuntimeHost({ hostname: 'localhost', host: 'localhost:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDbMock.indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-explicit-browser-key',
        subtle: subtleMocks,
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: createCredentialMock,
        get: vi.fn(),
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();
    const result = await deviceTrustClient.signTrustedDeviceChallenge({
      token: 'desktop-target-proof-token',
      scope: 'desktop_handoff_target',
      availableMethods: ['webauthn', 'browser_key'],
      challenge: 'explicit-browser-key',
      mode: 'enroll',
    }, {
      preferredMethod: 'browser_key',
    });

    expect(createCredentialMock).not.toHaveBeenCalled();
    expect(subtleMocks.generateKey).toHaveBeenCalledTimes(1);
    expect(subtleMocks.sign).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      method: 'browser_key',
      deviceId: expect.stringContaining('aura_'),
      publicKeySpkiBase64: expect.any(String),
      proofBase64: expect.any(String),
      challengeToken: 'desktop-target-proof-token',
      challengeScope: 'desktop_handoff_target',
    });
  });

  it('recovers from a transient IndexedDB open failure on the next proof attempt', async () => {
    const indexedDbMock = createIndexedDbMock();
    const transientError = new Error('IndexedDB is temporarily unavailable.');
    let openCount = 0;
    const flakyIndexedDb = {
      open: (...args) => {
        openCount += 1;
        if (openCount > 1) {
          return indexedDbMock.indexedDB.open(...args);
        }

        const request = {
          error: null,
          result: undefined,
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => {
          request.error = transientError;
          request.onerror?.();
        });
        return request;
      },
    };
    const subtleMocks = {
      generateKey: vi.fn().mockResolvedValue({
        privateKey: { kind: 'private-key' },
        publicKey: { kind: 'public-key' },
      }),
      exportKey: vi.fn().mockResolvedValue(Uint8Array.from([1, 2, 3, 4]).buffer),
      sign: vi.fn().mockResolvedValue(Uint8Array.from([5, 6, 7, 8]).buffer),
    };

    setRuntimeHost({ hostname: 'localhost', host: 'localhost:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: flakyIndexedDb });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-transient-indexeddb',
        subtle: subtleMocks,
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();
    const challenge = {
      availableMethods: ['browser_key'],
      challenge: 'transient-indexeddb',
      mode: 'enroll',
    };

    await expect(deviceTrustClient.signTrustedDeviceChallenge(challenge, {
      preferredMethod: 'browser_key',
    })).rejects.toThrow('IndexedDB is temporarily unavailable');

    await expect(deviceTrustClient.signTrustedDeviceChallenge(challenge, {
      preferredMethod: 'browser_key',
    })).resolves.toMatchObject({
      method: 'browser_key',
      proofBase64: expect.any(String),
    });

    expect(openCount).toBe(2);
    expect(subtleMocks.generateKey).toHaveBeenCalledTimes(1);
  });

  it('forces platform user verification for biometric passkey registration', async () => {
    const indexedDbMock = createIndexedDbMock();
    const createCredentialMock = vi.fn().mockResolvedValue({
      id: 'credential-id',
      rawId: Uint8Array.from([1, 2, 3, 4]).buffer,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: Uint8Array.from([5, 6, 7, 8]).buffer,
        attestationObject: Uint8Array.from([9, 10, 11, 12]).buffer,
        getTransports: () => ['internal'],
      },
    });

    setRuntimeHost({ hostname: 'localhost', host: 'localhost:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDbMock.indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-platform-passkey',
        subtle: {
          generateKey: vi.fn(),
          exportKey: vi.fn(),
          sign: vi.fn(),
        },
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: createCredentialMock,
        get: vi.fn(),
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();
    const result = await deviceTrustClient.signTrustedDeviceChallenge({
      availableMethods: ['webauthn'],
      challenge: 'platform-passkey',
      mode: 'enroll',
      webauthn: {
        registrationOptions: {
          challenge: 'cGxhdGZvcm0tcGFzc2tleQ',
          user: {
            id: 'dXNlci1pZA',
            name: 'member@example.com',
            displayName: 'Member',
          },
          rp: {
            id: 'localhost',
            name: 'Aura Trusted Device',
          },
          authenticatorSelection: {
            userVerification: 'preferred',
          },
        },
      },
    });

    expect(createCredentialMock).toHaveBeenCalledWith({
      publicKey: expect.objectContaining({
        authenticatorSelection: expect.objectContaining({
          authenticatorAttachment: 'platform',
          userVerification: 'required',
        }),
      }),
    });
    expect(result).toMatchObject({
      method: 'webauthn',
      deviceId: expect.stringContaining('aura_'),
      credential: expect.objectContaining({
        authenticatorAttachment: 'platform',
      }),
    });
  });

  it('requires user verification for biometric passkey assertions', async () => {
    const indexedDbMock = createIndexedDbMock();
    const getCredentialMock = vi.fn().mockResolvedValue({
      id: 'credential-id',
      rawId: Uint8Array.from([1, 2, 3, 4]).buffer,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: Uint8Array.from([5, 6, 7, 8]).buffer,
        authenticatorData: Uint8Array.from([9, 10, 11, 12]).buffer,
        signature: Uint8Array.from([13, 14, 15, 16]).buffer,
        userHandle: null,
      },
    });

    setRuntimeHost({ hostname: 'localhost', host: 'localhost:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDbMock.indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-platform-assertion',
        subtle: {
          generateKey: vi.fn(),
          exportKey: vi.fn(),
          sign: vi.fn(),
        },
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: vi.fn(),
        get: getCredentialMock,
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();
    await deviceTrustClient.signTrustedDeviceChallenge({
      availableMethods: ['webauthn'],
      challenge: 'platform-assertion',
      mode: 'assert',
      webauthn: {
        assertionOptions: {
          challenge: 'cGxhdGZvcm0tYXNzZXJ0aW9u',
          rpId: 'localhost',
          userVerification: 'preferred',
          allowCredentials: [{
            id: 'AQIDBA',
            type: 'public-key',
            transports: ['internal'],
          }],
        },
      },
    });

    expect(getCredentialMock).toHaveBeenCalledWith({
      publicKey: expect.objectContaining({
        userVerification: 'required',
      }),
    });
  });

  it('does not silently fall back to the browser key when passkey was explicitly chosen', async () => {
    const indexedDbMock = createIndexedDbMock();
    const createCredentialMock = vi.fn().mockRejectedValue(Object.assign(
      new Error('The relying party ID is not a registrable domain suffix of, nor equal to the current domain. Subsequently, an attempt to fetch the .well-known/webauthn resource of the claimed RP ID failed.'),
      { name: 'SecurityError' },
    ));
    const subtleMocks = {
      generateKey: vi.fn(),
      exportKey: vi.fn(),
      sign: vi.fn(),
    };

    setRuntimeHost({ hostname: 'localhost', host: 'localhost:4173' });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class PublicKeyCredential {} });
    Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDbMock.indexedDB });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => 'uuid-explicit-passkey',
        subtle: subtleMocks,
      },
    });
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: {
        create: createCredentialMock,
        get: vi.fn(),
      },
    });

    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.signTrustedDeviceChallenge({
      availableMethods: ['webauthn', 'browser_key'],
      challenge: 'explicit-passkey',
      mode: 'enroll',
      webauthn: {
        registrationOptions: {
          challenge: 'ZmFsbGJhY2staWQ',
          user: {
            id: 'dXNlci1pZA',
            name: 'member@example.com',
            displayName: 'Member',
          },
          rp: {
            id: 'localhost',
            name: 'Aura Trusted Device',
          },
        },
      },
    }, {
      preferredMethod: 'webauthn',
    })).rejects.toThrow('The relying party ID is not a registrable domain suffix');

    expect(createCredentialMock).toHaveBeenCalledTimes(1);
    expect(subtleMocks.generateKey).not.toHaveBeenCalled();
    expect(subtleMocks.sign).not.toHaveBeenCalled();
  });

  it('stores the trusted-device session token in sessionStorage by default', async () => {
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('shared-device-token');

    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('shared-device-token');
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('shared-device-token');
  });

  it('honors server expiry metadata for trusted-device session tokens', async () => {
    const deviceTrustClient = await loadDeviceTrustModule();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    deviceTrustClient.cacheTrustedDeviceSessionToken('expiring-device-token', expiresAt);

    const stored = JSON.parse(sessionStorage.getItem('aura_trusted_device_session_v1'));
    expect(stored).toEqual({
      token: 'expiring-device-token',
      expiresAt,
    });
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('expiring-device-token');
  });

  it('adopts the hosted-browser device identity with its desktop-bound session', async () => {
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47831',
      protocol: 'http:',
      origin: 'http://localhost:47831',
    });
    setDesktopBridge({ isDesktop: true });
    const deviceTrustClient = await loadDeviceTrustModule();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    deviceTrustClient.adoptTrustedDeviceSession({
      deviceId: 'aura_hosted_browser_device_1',
      deviceSessionToken: 'desktop-bound-device-session',
      expiresAt,
    });

    expect(deviceTrustClient.getTrustedDeviceId()).toBe('aura_hosted_browser_device_1');
    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBe('aura_hosted_browser_device_1');
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('desktop-bound-device-session');
    expect(JSON.parse(sessionStorage.getItem('aura_trusted_device_session_v1'))).toEqual({
      token: 'desktop-bound-device-session',
      expiresAt,
    });
  });

  it('mirrors the desktop session token to safeStorage and hydrates it at boot', async () => {
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47831',
      protocol: 'http:',
      origin: 'http://localhost:47831',
    });
    const secureStore = new Map();
    setDesktopBridge({
      isDesktop: true,
      readSecureStorage: async (key) => secureStore.get(key) || '',
      writeSecureStorage: async (key, value) => {
        secureStore.set(key, value);
        return true;
      },
    });
    const deviceTrustClient = await loadDeviceTrustModule();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    deviceTrustClient.cacheTrustedDeviceSessionToken('keychain-session-token', expiresAt);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secureStore.get('aura_trusted_device_session_v1')).toBeTruthy();
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();

    sessionStorage.clear();
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('');

    const restored = await deviceTrustClient.hydrateTrustedDeviceSessionFromSecureStorage();
    expect(restored).toBe(true);
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('keychain-session-token');
  });

  it('rejects an invalid hosted-browser device identity without replacing local state', async () => {
    localStorage.setItem('aura_trusted_device_id_v1', 'aura_existing_device_123');
    const deviceTrustClient = await loadDeviceTrustModule();

    expect(() => deviceTrustClient.adoptTrustedDeviceSession({
      deviceId: '../invalid',
      deviceSessionToken: 'desktop-bound-device-session',
    })).toThrow('Desktop trusted-device identity is invalid.');
    expect(deviceTrustClient.getTrustedDeviceId()).toBe('aura_existing_device_123');
    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('');
  });

  it('clears expired trusted-device session tokens before adding headers', async () => {
    process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION = 'true';
    const expiredValue = JSON.stringify({
      token: 'expired-device-token',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    sessionStorage.setItem('aura_trusted_device_session_v1', expiredValue);
    localStorage.setItem('aura_trusted_device_session_v1', expiredValue);
    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('');
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(deviceTrustClient.getTrustedDeviceHeaders()).not.toHaveProperty('X-Aura-Device-Session');
  });

  it('omits device identity headers when no CSPRNG is available', async () => {
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    // A browser with no Web Crypto at all must never emit a Math.random
    // device id: the identity is spoofable and would defeat device binding.
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: { subtle: {} },
    });

    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceHeaders()).toEqual({});
  });

  it('reads an existing tab-scoped trusted-device token without persisting it', async () => {
    sessionStorage.setItem('aura_trusted_device_session_v1', 'legacy-tab-token');
    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('legacy-tab-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('keeps hosted web trusted-device session tokens tab-scoped by default', async () => {
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('shared-device-token');

    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('shared-device-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('persists trusted-device session tokens when explicitly configured', async () => {
    process.env.VITE_PERSIST_TRUSTED_DEVICE_SESSION = 'true';
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('configured-device-token');

    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('configured-device-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBe('configured-device-token');
  });

  it('keeps desktop session tokens out of localStorage and mirrors them to safeStorage', async () => {
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47831',
      protocol: 'http:',
      origin: 'http://localhost:47831',
    });
    setUserAgent(`${originalUserAgent} Electron/37.2.1`);
    const secureStore = new Map();
    setDesktopBridge({
      isDesktop: true,
      readSecureStorage: async (key) => secureStore.get(key) || '',
      writeSecureStorage: async (key, value) => {
        secureStore.set(key, value);
        return true;
      },
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('desktop-device-token');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('desktop-device-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(secureStore.get('aura_trusted_device_session_v1')).toBeTruthy();
  });

  it('keeps native mobile session tokens session-scoped with no localStorage mirror', async () => {
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    setCapacitorBridge({
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('native-device-token');

    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('native-device-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('keeps desktop tokens out of localStorage when Electron uses a Chrome-like user agent', async () => {
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47831',
      protocol: 'http:',
      origin: 'http://localhost:47831',
    });
    setUserAgent('Mozilla/5.0 Chrome/124.0.0.0 Safari/537.36');
    const deviceTrustClient = await loadDeviceTrustModule();

    deviceTrustClient.cacheTrustedDeviceSessionToken('desktop-bridge-token');

    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('desktop-bridge-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('rotates a legacy loopback Electron identity into the desktop namespace before handoff sync', async () => {
    const indexedDbMock = createIndexedDbMock();
    const legacyDeviceId = 'aura_legacy_browser_device_123';
    const desktopDeviceId = 'aura_desktop_123e4567-e89b-42d3-a456-426614174000';
    indexedDbMock.records.set(legacyDeviceId, {
      deviceId: legacyDeviceId,
      privateKey: { type: 'private' },
    });
    localStorage.setItem('aura_trusted_device_id_v1', legacyDeviceId);
    localStorage.setItem('aura_trusted_device_session_v1', 'legacy-shared-session');
    localStorage.setItem('unrelated-desktop-setting', 'preserve-me');
    sessionStorage.setItem('aura_trusted_device_session_v1', 'legacy-tab-session');
    setRuntimeHost({
      hostname: '127.0.0.1',
      host: '127.0.0.1:47832',
      protocol: 'http:',
      origin: 'http://127.0.0.1:47832',
    });
    setDesktopBridge({ isDesktop: true });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: indexedDbMock.indexedDB,
    });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => desktopDeviceId.slice('aura_desktop_'.length),
      },
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.ensureDesktopHandoffTargetIdentity()).resolves.toEqual({
      deviceId: desktopDeviceId,
      rotated: true,
    });

    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBe(desktopDeviceId);
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(localStorage.getItem('unrelated-desktop-setting')).toBe('preserve-me');
    expect(indexedDbMock.records.has(legacyDeviceId)).toBe(false);
  });

  it('preserves an existing namespaced loopback Electron identity and its local proof state', async () => {
    const indexedDbMock = createIndexedDbMock();
    const desktopDeviceId = 'aura_desktop_123e4567-e89b-42d3-a456-426614174000';
    const randomUUID = vi.fn(() => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    indexedDbMock.records.set(desktopDeviceId, {
      deviceId: desktopDeviceId,
      privateKey: { type: 'private' },
    });
    localStorage.setItem('aura_trusted_device_id_v1', desktopDeviceId);
    localStorage.setItem('aura_trusted_device_session_v1', 'desktop-shared-session');
    sessionStorage.setItem('aura_trusted_device_session_v1', 'desktop-tab-session');
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47832',
      protocol: 'http:',
      origin: 'http://localhost:47832',
    });
    setDesktopBridge({ isDesktop: true });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: indexedDbMock.indexedDB,
    });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: { randomUUID },
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.ensureDesktopHandoffTargetIdentity()).resolves.toEqual({
      deviceId: desktopDeviceId,
      rotated: false,
    });

    expect(randomUUID).not.toHaveBeenCalled();
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBe('desktop-shared-session');
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('desktop-tab-session');
    expect(indexedDbMock.records.has(desktopDeviceId)).toBe(true);
  });

  it('force-rotates a namespaced loopback identity after the server reports a legacy collision', async () => {
    const indexedDbMock = createIndexedDbMock();
    const existingDeviceId = 'aura_desktop_123e4567-e89b-42d3-a456-426614174000';
    const rotatedDeviceId = 'aura_desktop_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    indexedDbMock.records.set(existingDeviceId, {
      deviceId: existingDeviceId,
      privateKey: { type: 'private' },
    });
    localStorage.setItem('aura_trusted_device_id_v1', existingDeviceId);
    localStorage.setItem('aura_trusted_device_session_v1', 'colliding-shared-session');
    sessionStorage.setItem('aura_trusted_device_session_v1', 'colliding-tab-session');
    setRuntimeHost({
      hostname: '127.0.0.1',
      host: '127.0.0.1:47832',
      protocol: 'http:',
      origin: 'http://127.0.0.1:47832',
    });
    setDesktopBridge({ isDesktop: true });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: indexedDbMock.indexedDB,
    });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: {
        randomUUID: () => rotatedDeviceId.slice('aura_desktop_'.length),
      },
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.ensureDesktopHandoffTargetIdentity({ force: true })).resolves.toEqual({
      deviceId: rotatedDeviceId,
      rotated: true,
    });

    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBe(rotatedDeviceId);
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(indexedDbMock.records.has(existingDeviceId)).toBe(false);
  });

  it('fails closed and keeps the legacy identity retryable when its local key cannot be removed', async () => {
    const legacyDeviceId = 'aura_legacy_browser_device_456';
    const randomUUID = vi.fn(() => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    localStorage.setItem('aura_trusted_device_id_v1', legacyDeviceId);
    localStorage.setItem('aura_trusted_device_session_v1', 'legacy-shared-session');
    sessionStorage.setItem('aura_trusted_device_session_v1', 'legacy-tab-session');
    setRuntimeHost({
      hostname: 'localhost',
      host: 'localhost:47832',
      protocol: 'http:',
      origin: 'http://localhost:47832',
    });
    setDesktopBridge({ isDesktop: true });
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: {
        open: () => {
          throw new Error('desktop key store unavailable');
        },
      },
    });
    Object.defineProperty(window, 'crypto', {
      configurable: true,
      value: { randomUUID },
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.ensureDesktopHandoffTargetIdentity()).rejects.toMatchObject({
      code: 'trusted_device_desktop_identity_migration_failed',
    });

    expect(randomUUID).not.toHaveBeenCalled();
    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBe(legacyDeviceId);
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('does not migrate a hosted browser identity or clear its session state', async () => {
    const hostedDeviceId = 'aura_hosted_browser_device_123';
    localStorage.setItem('aura_trusted_device_id_v1', hostedDeviceId);
    localStorage.setItem('aura_trusted_device_session_v1', 'hosted-shared-session');
    sessionStorage.setItem('aura_trusted_device_session_v1', 'hosted-tab-session');
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await expect(deviceTrustClient.ensureDesktopHandoffTargetIdentity()).resolves.toEqual({
      deviceId: hostedDeviceId,
      rotated: false,
    });

    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBe(hostedDeviceId);
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBe('hosted-shared-session');
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBe('hosted-tab-session');
  });

  it('does not promote an existing tab-scoped trusted-device token into shared storage on hosted web by default', async () => {
    setRuntimeHost({
      hostname: 'aurapilot.netlify.app',
      host: 'aurapilot.netlify.app',
      protocol: 'https:',
      origin: 'https://aurapilot.netlify.app',
    });
    sessionStorage.setItem('aura_trusted_device_session_v1', 'legacy-tab-token');
    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceSessionToken()).toBe('legacy-tab-token');
    expect(localStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
  });

  it('explicit trusted-device identity reset removes the device id and its stored key record', async () => {
    const { indexedDB, records } = createIndexedDbMock();
    const deviceId = 'aura_explicit_reset_device';
    records.set(deviceId, { deviceId, privateKey: { type: 'private' } });
    localStorage.setItem('aura_trusted_device_id_v1', deviceId);
    sessionStorage.setItem('aura_trusted_device_session_v1', 'device-session-token');
    Object.defineProperty(window, 'indexedDB', {
      configurable: true,
      value: indexedDB,
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    await deviceTrustClient.resetTrustedDeviceIdentity();

    expect(localStorage.getItem('aura_trusted_device_id_v1')).toBeNull();
    expect(sessionStorage.getItem('aura_trusted_device_session_v1')).toBeNull();
    expect(records.has(deviceId)).toBe(false);
  });

  it('includes the current browser origin in trusted-device headers for session bootstrap requests', async () => {
    setRuntimeHost({
      hostname: 'aurapilot.vercel.app',
      host: 'aurapilot.vercel.app',
      protocol: 'https:',
      origin: 'https://aurapilot.vercel.app',
    });
    const deviceTrustClient = await loadDeviceTrustModule();

    expect(deviceTrustClient.getTrustedDeviceHeaders()).toMatchObject({
      'X-Aura-Client-Origin': 'https://aurapilot.vercel.app',
      'X-Aura-Device-Id': expect.stringContaining('aura_'),
      'X-Aura-Device-Label': expect.any(String),
    });
  });
});
