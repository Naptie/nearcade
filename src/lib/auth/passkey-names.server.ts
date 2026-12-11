import { getAuthenticatorName } from '@better-auth/passkey';

const PLATFORM_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/Linux/, 'Linux']
];

const EXTERNAL_TRANSPORTS = new Set(['usb', 'nfc', 'ble']);

export function inferFallbackPasskeyName({
  transports,
  userAgent
}: {
  transports?: readonly string[] | null;
  userAgent?: string | null;
}): string {
  const normalizedTransports = new Set(
    (transports ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  const hasInternal = normalizedTransports.has('internal');

  if (!hasInternal && [...normalizedTransports].some((t) => EXTERNAL_TRANSPORTS.has(t))) {
    return 'Security Key';
  }

  if (!hasInternal && normalizedTransports.has('hybrid')) {
    return 'Mobile Passkey';
  }

  if (userAgent) {
    for (const [pattern, label] of PLATFORM_PATTERNS) {
      if (pattern.test(userAgent)) {
        return label;
      }
    }
  }

  return 'Passkey';
}

export function deduplicatePasskeyName(baseName: string, existingNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const name of existingNames) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) {
      taken.add(trimmed);
    }
  }

  const normalizedBase = baseName.trim();
  if (!taken.has(normalizedBase.toLowerCase())) {
    return normalizedBase;
  }

  let index = 2;
  while (taken.has(`${normalizedBase} (${index})`.toLowerCase())) {
    index++;
  }
  return `${normalizedBase} (${index})`;
}

export function resolveDefaultPasskeyName({
  aaguid,
  mdsName,
  transports,
  userAgent,
  existingNames
}: {
  aaguid?: string | null;
  mdsName?: string | null;
  transports?: readonly string[] | null;
  userAgent?: string | null;
  existingNames: Iterable<string>;
}): string {
  const baseName =
    mdsName?.trim() ||
    getAuthenticatorName(aaguid) ||
    inferFallbackPasskeyName({ transports, userAgent });

  return deduplicatePasskeyName(baseName, existingNames);
}
