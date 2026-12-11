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

export function formatPasskeyError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
  }

  return String(error);
}
