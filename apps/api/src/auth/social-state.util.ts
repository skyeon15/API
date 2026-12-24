import { randomBytes } from 'node:crypto';
import type { JwtService } from '@nestjs/jwt';
import { CONFIG } from '../common/constants.js';
import { resolveApiBaseUrl } from '../common/utils/request-url.util.js';
import { COOKIE_OPTIONS } from './session-cookie.util.js';

/**
 * 소셜 로그인의 state. 시작한 브라우저에 서명 쿠키로 남겨 두고 콜백에서 맞춰 본다.
 * 맞춰 보지 않으면 남이 만든 콜백 주소를 누른 사람이 그 남의 계정으로 로그인된다.
 *
 * 돌아갈 주소도 쿠키에 둔다 — 제공자를 거쳐 오는 값(state)에 실으면 아무 사이트로나 보낼 수 있다.
 * 🔴 토큰에 `sub` 를 넣지 않는다. 같은 비밀키라 `sub` 가 있으면 세션 토큰으로 통한다.
 */
const STATE_COOKIE = 'social_state';
const STATE_TYPE = 'social-state';
const STATE_TTL_SEC = 10 * 60;
// 쿠키는 더 오래 둔다 — 10분이 지나 로그인은 거절해도 시작한 로그인 화면으로는 돌려보낸다(`startedLoginUrl`)
const COOKIE_TTL_SEC = 60 * 60;

/** 플랫폼 자신의 주소만 허용한다. 그 밖에는 내 정보 화면으로 보낸다. */
export function safeSocialRedirect(req: any, redirect: unknown): string {
  const fallback = `${CONFIG.WEB_URL}/profile`;
  if (typeof redirect !== 'string' || !redirect) return fallback;
  try {
    const requestOrigin = new URL(resolveApiBaseUrl(req)).origin;
    const target = new URL(redirect, requestOrigin);
    return [requestOrigin, new URL(CONFIG.WEB_URL).origin].includes(target.origin)
      ? target.toString()
      : fallback;
  } catch {
    return fallback;
  }
}

/** state 를 만들어 쿠키에 묶고 돌려준다. 제공자 인가 주소에 그대로 싣는다. */
export function issueSocialState(
  jwt: JwtService,
  req: any,
  res: any,
  provider: string,
  redirect: unknown,
): string {
  const state = randomBytes(16).toString('hex');
  const token = jwt.sign(
    { typ: STATE_TYPE, provider, state, redirect: safeSocialRedirect(req, redirect) },
    { expiresIn: STATE_TTL_SEC },
  );
  res.cookie(STATE_COOKIE, token, { ...COOKIE_OPTIONS, maxAge: COOKIE_TTL_SEC * 1000 });
  return state;
}

/** 이 브라우저가 시작한 로그인이면 돌아갈 주소, 아니면 null. 한 번 쓰면 지운다. */
export function consumeSocialState(
  jwt: JwtService,
  req: any,
  res: any,
  provider: string,
  state: unknown,
): string | null {
  const token = req.cookies?.[STATE_COOKIE];
  if (!token) return null;
  res.clearCookie(STATE_COOKIE, COOKIE_OPTIONS);
  try {
    const payload: any = jwt.verify(token);
    return payload?.typ === STATE_TYPE &&
      payload.provider === provider &&
      typeof state === 'string' &&
      payload.state === state
      ? payload.redirect
      : null;
  } catch {
    return null;
  }
}

/**
 * 거절된 콜백이 돌아갈 로그인 화면 주소(어느 서비스로 로그인 중이었는지가 쿼리에 있다). 모르면 null.
 * 🔴 로그인시키는 근거로 쓰지 않는다 — 만료를 보지 않는다.
 */
export function startedLoginUrl(jwt: JwtService, req: any): URL | null {
  try {
    const payload: any = jwt.verify(req.cookies?.[STATE_COOKIE], { ignoreExpiration: true });
    if (payload?.typ !== STATE_TYPE) return null;
    const url = new URL(payload.redirect);
    return url.pathname === '/login' ? url : null;
  } catch {
    return null;
  }
}
