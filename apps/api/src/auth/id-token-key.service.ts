import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { CONFIG } from '../common/constants.js';

/**
 * id_token 의 `iss`. discovery 문서(`{issuer}/.well-known/openid-configuration`)가 실제로 열리는
 * 공개 API 주소여야 한다 — 웹이 `/api/*` 를 API 로 넘기므로 기본값은 `{웹 주소}/api` 다.
 */
export function oidcIssuer(): string {
  return (process.env.API_OIDC_ISSUER || `${CONFIG.WEB_URL}/api`).replace(
    /\/$/,
    '',
  );
}

type SigningKey = {
  privateKey: string;
  kid: string;
  jwk: Record<string, unknown>;
};

/**
 * id_token 서명 열쇠(RS256)와 공개키 목록(JWKS).
 *
 * 액세스 토큰·세션 토큰은 플랫폼만 검증하므로 대칭키(HS256)로 충분하지만, id_token 은
 * **연동 서비스가** 검증한다. 대칭키로는 검증 수단을 줄 수 없어서(비밀키를 나눠 줘야 한다)
 * id_token 만 공개키 방식으로 서명하고 공개키를 `GET /auth/jwks` 로 내준다.
 *
 * 개인키는 `API_OIDC_PRIVATE_KEY`(PEM). 한 줄로 넣을 수 있게 `\n` 표기와 base64 로 감싼 PEM 도 받는다.
 * 🔴 없거나 읽을 수 없으면 종전처럼 HS256 으로 서명하고 JWKS 는 비어 있다 — 열쇠를 부팅 때
 *    임의로 만들면 재시작마다 공개키가 바뀌어, 공개키를 캐시해 둔 서비스의 로그인이 조용히 깨진다.
 * 🔴 모듈의 `JwtService` 로 서명하지 않는다 — 플랫폼 비밀키가 기본값이라 `privateKey` 를 넘겨도
 *    비밀키가 먼저 잡힌다(`social-token.service.ts` 의 애플 검증과 같은 함정).
 */
@Injectable()
export class IdTokenKeyService {
  private readonly logger = new Logger(IdTokenKeyService.name);
  private readonly rsaJwt = new JwtService({});
  private readonly key: SigningKey | null;

  constructor(private readonly jwtService: JwtService) {
    this.key = this.loadKey(process.env.API_OIDC_PRIVATE_KEY);
  }

  sign(payload: Record<string, unknown>, expiresIn: string): string {
    if (!this.key)
      return this.jwtService.sign(payload, { expiresIn: expiresIn as any });
    return this.rsaJwt.sign(payload, {
      privateKey: this.key.privateKey,
      algorithm: 'RS256',
      keyid: this.key.kid,
      expiresIn: expiresIn as any,
    });
  }

  /** 서명 알고리즘. discovery 문서가 실제 동작과 어긋나지 않게 여기서 묻는다. */
  get algorithm(): 'RS256' | 'HS256' {
    return this.key ? 'RS256' : 'HS256';
  }

  jwks(): { keys: Record<string, unknown>[] } {
    return { keys: this.key ? [this.key.jwk] : [] };
  }

  private loadKey(raw: string | undefined): SigningKey | null {
    if (!raw?.trim()) {
      this.logger.warn(
        'API_OIDC_PRIVATE_KEY 가 없어 id_token 을 HS256 으로 서명합니다(JWKS 비어 있음).',
      );
      return null;
    }
    try {
      let pem = raw.trim().replace(/\\n/g, '\n');
      if (!pem.startsWith('-----'))
        pem = Buffer.from(pem, 'base64').toString('utf8');
      const privateKey = createPrivateKey(pem);
      if (privateKey.asymmetricKeyType !== 'rsa')
        throw new Error('RSA 열쇠가 아닙니다');
      const { n, e } = createPublicKey(privateKey).export({ format: 'jwk' });
      // RFC 7638 지문을 kid 로 쓴다 — 열쇠를 바꾸면 kid 도 바뀌어 검증 쪽이 새 공개키를 다시 받아 간다.
      const kid = createHash('sha256')
        .update(JSON.stringify({ e, kty: 'RSA', n }))
        .digest('base64url');
      return {
        privateKey: privateKey.export({
          type: 'pkcs8',
          format: 'pem',
        }) as string,
        kid,
        jwk: { kty: 'RSA', n, e, kid, alg: 'RS256', use: 'sig' },
      };
    } catch (error) {
      this.logger.error(
        `API_OIDC_PRIVATE_KEY 를 읽지 못해 id_token 을 HS256 으로 서명합니다: ${(error as Error).message}`,
      );
      return null;
    }
  }
}
