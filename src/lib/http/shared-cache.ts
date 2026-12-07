function directivesOf(response: Response): Set<string> {
  return new Set(
    (response.headers.get('Cache-Control') ?? '')
      .split(',')
      .map((directive) => directive.trim().toLowerCase().split('=')[0])
      .filter(Boolean)
  );
}

export function isPublicCacheable(response: Response): boolean {
  const directives = directivesOf(response);
  return (
    response.status === 200 &&
    directives.has('public') &&
    !['private', 'no-store', 'no-cache'].some((directive) => directives.has(directive))
  );
}

export function isLocallyCacheable(response: Response): boolean {
  return (
    response.status === 200 &&
    response.headers.get('Content-Type')?.toLowerCase().startsWith('text/html') === true &&
    !directivesOf(response).has('no-store')
  );
}
