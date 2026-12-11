import { dev } from '$app/environment';
import { env } from '$env/dynamic/private';

function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];

  const seen = new Set<string>();
  const origins: string[] = [];

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    try {
      const origin = new URL(trimmed).origin;
      if (!seen.has(origin)) {
        seen.add(origin);
        origins.push(origin);
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }

  return origins;
}

export interface PasskeyConfig {
  rpID: string | undefined;
  rpName: string;
  origins: string[];
  webauthnRelatedOrigins: string[];
}

/**
 * Derive WebAuthn / Passkey Relying Party configuration from environment variables
 * without hardcoding any domain names.
 */
export function getPasskeyConfig(): PasskeyConfig {
  const allowedOrigins = parseOrigins(env.ALLOWED_ORIGINS);
  const explicitPasskeyOrigins = parseOrigins(env.PASSKEY_ORIGINS);

  const webauthnRelatedOrigins = (
    explicitPasskeyOrigins.length > 0 ? explicitPasskeyOrigins : allowedOrigins
  ).filter((origin) => {
    try {
      return new URL(origin).protocol === 'https:';
    } catch {
      return false;
    }
  });

  const origins = Array.from(new Set([...explicitPasskeyOrigins, ...allowedOrigins]));

  const explicitRpId = env.PASSKEY_RP_ID?.trim();
  let rpID: string | undefined;
  if (explicitRpId) {
    rpID = explicitRpId;
  } else if (dev) {
    rpID = 'localhost';
  } else if (webauthnRelatedOrigins[0]) {
    rpID = new URL(webauthnRelatedOrigins[0]).hostname;
  } else if (allowedOrigins[0]) {
    rpID = new URL(allowedOrigins[0]).hostname;
  }

  const rpName = env.PASSKEY_RP_NAME?.trim() || 'nearcade';

  return {
    rpID,
    rpName,
    origins,
    webauthnRelatedOrigins
  };
}
