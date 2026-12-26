/// <reference types="@capacitor-firebase/authentication" />

import type { CapacitorConfig } from '@capacitor/cli';

const hostedMobileUrl = process.env.AURA_MOBILE_HOSTED_URL || 'https://dip82eloip5zb.cloudfront.net';

const config: CapacitorConfig = {
  appId: 'com.aura.marketplace.mobile',
  appName: 'Aura Marketplace',
  webDir: 'dist',
  server: {
    url: hostedMobileUrl,
    cleartext: false,
    allowNavigation: [
      'dip82eloip5zb.cloudfront.net',
      // Authoritative storefront host plus required OAuth provider hosts.
      // allowNavigation origins get the native bridge injected, so retired or
      // wildcard storefront hosts must stay out of this list.
      'accounts.google.com',
      'google.com',
      'www.google.com',
      'facebook.com',
      'www.facebook.com',
      'm.facebook.com',
      'mobile.facebook.com',
      'github.com',
      'www.github.com',
      'x.com',
      'www.x.com',
      'twitter.com',
      'api.twitter.com',
      'oauth.twitter.com',
      'billy-b674c.firebaseapp.com',
      'billy-b674c.web.app',
    ],
  },
  plugins: {
    FirebaseAuthentication: {
      authDomain: 'billy-b674c.firebaseapp.com',
      // All call-sites pass skipNativeAuth: true and complete sign-in through
      // the web SDK (nativeSocialAuth.js), so the config must not claim
      // native token persistence.
      skipNativeAuth: true,
      providers: ['google.com', 'facebook.com', 'github.com', 'twitter.com'],
    },
    SplashScreen: {
      launchShowDuration: 1400,
      backgroundColor: '#030712',
      showSpinner: false,
    },
    StatusBar: {
      style: 'LIGHT',
      backgroundColor: '#030712',
    },
  },
};

export default config;
