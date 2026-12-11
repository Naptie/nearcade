export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials !== 'undefined'
  );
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
};

export async function signalUnknownPasskeyCredential(
  rpId: string | null | undefined,
  credentialId: string | null | undefined
): Promise<void> {
  if (typeof window === 'undefined' || !rpId || !credentialId) {
    return;
  }

  const credCtor = window.PublicKeyCredential as PublicKeyCredentialWithSignal | undefined;
  if (typeof credCtor?.signalUnknownCredential !== 'function') {
    return;
  }

  try {
    await credCtor.signalUnknownCredential({ rpId, credentialId });
  } catch (err) {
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
