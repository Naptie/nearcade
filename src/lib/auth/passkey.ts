import { m } from '$lib/paraglide/messages';
import { toast, toastErrorWithCopy } from '$lib/notifications/toast.svelte';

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

const INVALID_DOMAIN_ERROR_CODES = new Set(['ERROR_INVALID_RP_ID', 'ERROR_INVALID_DOMAIN']);

const UNSUPPORTED_AUTHENTICATOR_ERROR_CODES = new Set([
  'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT',
  'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT'
]);

function extractErrorInfo(error: unknown): { code?: string; name?: string; message?: string } {
  if (!error || typeof error !== 'object') {
    return {};
  }

  const candidate = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    body?: { code?: unknown; message?: unknown };
  };

  const code =
    typeof candidate.code === 'string'
      ? candidate.code
      : typeof candidate.body?.code === 'string'
        ? candidate.body.code
        : undefined;

  const message =
    typeof candidate.message === 'string'
      ? candidate.message
      : typeof candidate.body?.message === 'string'
        ? candidate.body.message
        : undefined;

  const name = typeof candidate.name === 'string' ? candidate.name : undefined;

  return { code, name, message };
}

export function isPasskeyCancelledError(error: unknown): boolean {
  const { code, name } = extractErrorInfo(error);
  if (code && CANCELLED_ERROR_CODES.has(code)) {
    return true;
  }
  return name === 'AbortError' || name === 'NotAllowedError';
}

export function isPasskeyNotFoundError(error: unknown): boolean {
  const { code, message } = extractErrorInfo(error);
  return code === 'PASSKEY_NOT_FOUND' || message?.trim().toLowerCase() === 'passkey not found';
}

export function isPasskeyPreviouslyRegisteredError(error: unknown): boolean {
  const { code, message } = extractErrorInfo(error);
  return (
    code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' ||
    code === 'PREVIOUSLY_REGISTERED' ||
    message?.trim().toLowerCase() === 'previously registered'
  );
}

export function isPasskeyInvalidDomainError(error: unknown): boolean {
  const { code } = extractErrorInfo(error);
  return !!code && INVALID_DOMAIN_ERROR_CODES.has(code);
}

export function isPasskeyChallengeExpiredError(error: unknown): boolean {
  const { code } = extractErrorInfo(error);
  return code === 'CHALLENGE_NOT_FOUND';
}

export function isPasskeyUnsupportedAuthenticatorError(error: unknown): boolean {
  const { code } = extractErrorInfo(error);
  return !!code && UNSUPPORTED_AUTHENTICATOR_ERROR_CODES.has(code);
}

export function isPasskeyAuthFailedError(error: unknown): boolean {
  const { code } = extractErrorInfo(error);
  return code === 'AUTHENTICATION_FAILED';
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
    const { name } = extractErrorInfo(err);
    // Safari/WebKit rejects Signal API calls made from Related Origins (cross-origin rpId) with SecurityError.
    if (name !== 'SecurityError') {
      console.warn('Failed to signal unknown passkey credential:', err);
    }
  }
}

export function formatPasskeyError(error: unknown): string {
  const { message } = extractErrorInfo(error);
  if (message?.trim()) {
    return message;
  }

  return String(error);
}

export async function handlePasskeySignInError(
  error: unknown,
  options?: {
    rpId?: string | null;
    credentialId?: string | null;
  }
): Promise<void> {
  if (isPasskeyCancelledError(error)) {
    return;
  }

  if (isPasskeyNotFoundError(error)) {
    await signalUnknownPasskeyCredential(options?.rpId, options?.credentialId);
    toast(m.passkey_not_found_error(), { type: 'error' });
    return;
  }

  if (isPasskeyInvalidDomainError(error)) {
    toast(m.passkey_invalid_domain_error(), { type: 'error' });
    return;
  }

  if (isPasskeyChallengeExpiredError(error)) {
    toast(m.passkey_challenge_expired_error(), { type: 'error' });
    return;
  }

  if (isPasskeyAuthFailedError(error)) {
    toast(m.passkey_auth_failed_error(), { type: 'error' });
    return;
  }

  console.error('Failed to sign in with passkey:', error);
  toastErrorWithCopy(
    m.passkey_sign_in_failed(),
    formatPasskeyError(error),
    'Failed to sign in with passkey.'
  );
}

export function handlePasskeyAddError(error: unknown): void {
  if (isPasskeyCancelledError(error)) {
    return;
  }

  if (isPasskeyPreviouslyRegisteredError(error)) {
    toast(m.passkey_previously_registered(), { type: 'warning' });
    return;
  }

  if (isPasskeyInvalidDomainError(error)) {
    toast(m.passkey_invalid_domain_error(), { type: 'error' });
    return;
  }

  if (isPasskeyChallengeExpiredError(error)) {
    toast(m.passkey_challenge_expired_error(), { type: 'error' });
    return;
  }

  if (isPasskeyUnsupportedAuthenticatorError(error)) {
    toast(m.passkey_authenticator_unsupported_error(), { type: 'error' });
    return;
  }

  console.error('Failed to add passkey:', error);
  toastErrorWithCopy(m.passkey_add_failed(), formatPasskeyError(error), 'Failed to add passkey.');
}
