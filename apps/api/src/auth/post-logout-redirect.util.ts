function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
}

/**
 * 공동 로그아웃 뒤 돌아갈 주소. 등록된 redirect_uri 중 하나와 origin 이 정확히 같을 때만 돌려주고
 * 아니면 null 이다(오픈 리다이렉트 방지). 받은 문자열이 아니라 해석을 마친 주소를 돌려준다 —
 * 브라우저가 다르게 읽을 여지(역슬래시·제어 문자)를 남기지 않는다.
 */
export function resolvePostLogoutRedirect(
  redirectUris: string[], requested: unknown, state: unknown,
): string | null {
  const target = parseHttpUrl(requested);
  if (!target || target.username || target.password) return null;
  if (!redirectUris.some((uri) => parseHttpUrl(uri)?.origin === target.origin)) return null;
  if (typeof state === 'string' && state) target.searchParams.set('state', state);
  return target.toString();
}
