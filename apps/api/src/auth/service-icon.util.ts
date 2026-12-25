import { loadHtml } from '../common/utils/html.util.js';
import { publicFetch } from '../common/utils/public-fetch.util.js';

const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 10 * 60 * 1000; // 서비스가 잠깐 죽었던 것이면 곧 다시 찾는다
const TIMEOUT_MS = 3000;

const cache = new Map<string, { icon: Promise<string | null>; expiresAt: number }>();

/** 서비스 홈페이지로 볼 수 있는 origin. 개발용 주소(포트·점 없는 이름)와 Cloudflare Access 콜백은 뺀다 */
function siteOrigins(redirectUris: string[]): string[] {
  const origins = redirectUris.flatMap((uri) => {
    try {
      const url = new URL(uri);
      const usable =
        url.protocol === 'https:' &&
        !url.port &&
        url.hostname.includes('.') &&
        !url.hostname.endsWith('.cloudflareaccess.com');
      return usable ? [url.origin] : [];
    } catch {
      return [];
    }
  });
  return [...new Set(origins)];
}

/** 선명한 순서: SVG → 애플 터치 아이콘(보통 180px) → 크기가 큰 것 */
function score(link: Record<string, string>): number {
  if (link.type === 'image/svg+xml' || /\.svg(\?|$)/i.test(link.href)) return 10_000;
  if (/apple-touch-icon/i.test(link.rel)) return 5_000;
  return Math.max(0, ...(link.sizes ?? '').split(/\s+/).map((size) => parseInt(size, 10) || 0));
}

const get = (url: string) => publicFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

/** 실제로 그림이 오는 주소인지. 없는 주소에 HTML 이나 빈 응답을 200 으로 주는 곳이 있다 */
async function isImage(url: string): Promise<boolean> {
  try {
    const res = await get(url);
    if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) {
      await res.body?.cancel();
      return false;
    }
    return (await res.arrayBuffer()).byteLength > 0;
  } catch {
    return false;
  }
}

async function findIcon(origin: string): Promise<string | null> {
  try {
    const res = await get(`${origin}/`);
    const links = res.ok ? loadHtml(await res.text())('link[rel][href]').attributes() : [];
    const candidates = links
      .filter((link) => /(^|\s)(icon|apple-touch-icon)(\s|$)/i.test(link.rel))
      .sort((a, b) => score(b) - score(a))
      .map((link) => new URL(link.href, res.url || origin).href);
    for (const url of [...candidates.slice(0, 4), `${origin}/favicon.ico`]) {
      if (url.startsWith('https://') && (await isImage(url))) return url;
    }
  } catch {
    // 응답하지 않는 서비스. 기본 로고로 보인다
  }
  return null;
}

/** 등록된 콜백 주소로 서비스 홈페이지를 찾아 파비콘 주소를 돌려준다. 없으면 null */
export async function serviceIconOf(redirectUris: string[]): Promise<string | null> {
  for (const origin of siteOrigins(redirectUris)) {
    let entry = cache.get(origin);
    if (!entry || entry.expiresAt <= Date.now()) {
      const created = { icon: findIcon(origin), expiresAt: Date.now() + FOUND_TTL_MS };
      cache.set(origin, created);
      void created.icon.then((icon) => {
        if (!icon) created.expiresAt = Date.now() + MISSING_TTL_MS;
      });
      entry = created;
    }
    const icon = await entry.icon;
    if (icon) return icon;
  }
  return null;
}
