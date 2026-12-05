/// Build-time configuration. Everything here is public; there are no secrets in the client.
library;

const String kApiBase = String.fromEnvironment('ARCOD_API_BASE', defaultValue: 'https://api.arcod.xyz');
const String kWebBase = String.fromEnvironment('ARCOD_WEB_BASE', defaultValue: 'https://arcod.xyz');

/// Dev/test only: skip Supabase and use a fake bearer token (for running against a local stub API).
const bool kDevFakeAuth = bool.fromEnvironment('ARCOD_DEV_FAKE_AUTH');

/// Keep in sync with `version:` in pubspec.yaml.
const String kAppVersion = '0.1.0';

/// Sent as `X-Arcod-Client`; the backend gates on the minimum version.
const String kClientHeader = 'desktop/$kAppVersion';

/// Sent as User-Agent. Must not contain words the backend's bot filter rejects.
const String kUserAgent = 'ArcodDesktop/$kAppVersion';
