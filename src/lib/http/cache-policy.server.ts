export function applyCachePolicy(request: Request, original: Response): Response {
  if (original.headers.has('Cache-Control') || request.method === 'OPTIONS') return original;
  const response = new Response(original.body, original);

  if (
    response.status >= 500 ||
    (request.method !== 'GET' && request.method !== 'HEAD') ||
    !response.headers.get('Content-Type')?.toLowerCase().startsWith('text/html')
  ) {
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  response.headers.set('Cache-Control', 'private, no-cache');
  const vary = response.headers.get('Vary');
  if (vary?.trim() === '*') return response;
  const fields = vary
    ? vary
        .split(',')
        .map((field) => field.trim())
        .filter(Boolean)
    : [];
  const existing = new Set(fields.map((field) => field.toLowerCase()));
  for (const field of ['Accept-Language', 'Cookie']) {
    if (!existing.has(field.toLowerCase())) fields.push(field);
  }
  response.headers.set('Vary', fields.join(', '));
  return response;
}
