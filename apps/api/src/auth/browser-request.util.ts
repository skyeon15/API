import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { CONFIG } from '../common/constants.js';
import { COOKIE_OPTIONS } from './session-cookie.util.js';

/** 인증코드를 요청한 브라우저에 묶는 쿠키(코드 수명과 같은 5분). */
export const CHALLENGE_COOKIE = { ...COOKIE_OPTIONS, sameSite: 'strict' as const, maxAge: 5 * 60 * 1000 };

export function assertBrowserRequest(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  // CORS is permissive for other API consumers; auth mutations require our web origin.
  if (req.headers.origin !== new URL(CONFIG.WEB_URL).origin ||
    req.headers['sec-fetch-site'] === 'cross-site') {
    throw new ForbiddenException('허용되지 않은 요청입니다.');
  }
  if (!req.is('application/json')) throw new BadRequestException('JSON 요청이 필요합니다.');
}
