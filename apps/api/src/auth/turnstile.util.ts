import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { CONFIG } from '../common/constants.js';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const logger = new Logger('Turnstile');

function keys() {
  const siteKey = process.env.API_TURNSTILE_SITE_KEY?.trim() || '';
  const secret = process.env.API_TURNSTILE_SECRET_KEY?.trim() || '';
  // 하나만 있으면 아무도 통과할 수 없으므로 끈다. 조용히 꺼지지 않게 로그를 남긴다
  if (Boolean(siteKey) !== Boolean(secret)) {
    logger.error('API_TURNSTILE_SITE_KEY·API_TURNSTILE_SECRET_KEY 중 하나만 설정되어 사람 확인이 꺼져 있습니다.');
  }
  return siteKey && secret ? { siteKey, secret } : null;
}

/** 화면이 위젯을 그릴 때 쓰는 공개키. 사람 확인이 꺼져 있으면 null */
export const turnstileSiteKey = () => keys()?.siteKey ?? null;

/**
 * Cloudflare Turnstile(사람 확인) 검사. 키가 없으면(로컬 개발) 건너뛴다.
 * Cloudflare 에 물어볼 수 없을 때는 통과시키지 않는다.
 */
export async function assertHuman(token: unknown, action: string) {
  const config = keys();
  if (!config) return;
  if (typeof token !== 'string' || !token || token.length > 2048) {
    throw new BadRequestException('보안 확인이 필요합니다. 화면을 새로고침한 뒤 다시 시도해주세요.');
  }
  let result: any;
  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: config.secret, response: token }),
      signal: AbortSignal.timeout(5000),
    });
    result = await response.json();
  } catch {
    result = null;
  }
  const codes: string[] = result?.['error-codes'] ?? [];
  // 응답이 없거나 비밀키·Cloudflare 쪽 문제면 접속자 잘못이 아니다
  if (typeof result?.success !== 'boolean' ||
    codes.some((code) => code.endsWith('-input-secret') || code === 'internal-error')) {
    logger.error(`사람 확인 서버 오류: ${codes.join(', ') || '응답 없음'}`);
    throw new ServiceUnavailableException('보안 확인을 잠시 사용할 수 없습니다. 다른 로그인 수단을 이용해주세요.');
  }
  // 다른 사이트나 다른 용도로 받은 토큰을 가져다 쓰지 못하게 한다
  if (!result.success || result.action !== action ||
    result.hostname !== new URL(CONFIG.WEB_URL).hostname) {
    throw new BadRequestException('보안 확인에 실패했습니다. 다시 시도해주세요.');
  }
}
