export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials !== 'undefined'
  );
}

export function debugPasskey(event: string, details: Record<string, unknown>): void {
  if (typeof console === 'undefined') return;
  console.info('[passkey-debug]', event, details);
}

const CANCELLED_ERROR_CODES = new Set([
  'AUTH_CANCELLED',
  'REGISTRATION_CANCELLED',
  'ERROR_CEREMONY_ABORTED'
]);

export function isPasskeyCancelledError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof candidate.code === 'string' && CANCELLED_ERROR_CODES.has(candidate.code)) {
    return true;
  }
  if (candidate.name === 'AbortError' || candidate.name === 'NotAllowedError') {
    return true;
  }

  return false;
}

export function isPasskeyNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  return (error as { code?: unknown }).code === 'PASSKEY_NOT_FOUND';
}

type PublicKeyCredentialWithSignal = typeof PublicKeyCredential & {
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  signalAllAcceptedCredentials?: unknown;
};

export async function signalUnknownPasskeyCredential(
  rpId: string | null | undefined,
  credentialId: string | null | undefined
): Promise<void> {
  const credCtor =
    typeof window !== 'undefined'
      ? (window.PublicKeyCredential as PublicKeyCredentialWithSignal | undefined)
      : undefined;

  debugPasskey('signalUnknownCredential:start', {
    origin: typeof window !== 'undefined' ? window.location.origin : undefined,
    rpId: rpId ?? null,
    credentialId: credentialId ?? null,
    credentialIdLength: credentialId?.length ?? 0,
    hasPublicKeyCredential:
      typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined',
    hasSignalUnknownCredential: typeof credCtor?.signalUnknownCredential === 'function',
    hasSignalAllAcceptedCredentials: typeof credCtor?.signalAllAcceptedCredentials === 'function',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined
  });

  if (typeof window === 'undefined' || !rpId || !credentialId) {
    debugPasskey('signalUnknownCredential:skipped', {
      reason: !rpId ? 'missing_rpId' : !credentialId ? 'missing_credentialId' : 'no_window'
    });
    return;
  }

  if (typeof credCtor?.signalUnknownCredential !== 'function') {
    debugPasskey('signalUnknownCredential:skipped', { reason: 'api_unsupported' });
    return;
  }

  const startedAt = performance.now();
  try {
    await credCtor.signalUnknownCredential({ rpId, credentialId });
    debugPasskey('signalUnknownCredential:resolved', {
      rpId,
      credentialId,
      elapsedMs: Math.round(performance.now() - startedAt)
    });
  } catch (err) {
    const errObj = err as { name?: unknown; code?: unknown; message?: unknown } | null;
    debugPasskey('signalUnknownCredential:rejected', {
      rpId,
      credentialId,
      elapsedMs: Math.round(performance.now() - startedAt),
      name: errObj?.name,
      code: errObj?.code,
      message: errObj?.message,
      raw: String(err)
    });
    console.warn('Failed to signal unknown passkey credential:', err);
  }
}

export function formatPasskeyError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  }

  return String(error);
}
