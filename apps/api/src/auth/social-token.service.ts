import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import axios from 'axios';
import { createPublicKey } from 'node:crypto';
import { AuthService } from './auth.service.js';
import { SocialProvider } from './entities/user-social-account.entity.js';

const TIMEOUT_MS = 5000;
const APPLE_KEYS_TTL_MS = 10 * 60 * 1000;

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * 앱이 네이티브 SDK 로 받은 소셜 토큰을 제공자에 확인해 프로필로 바꾼다.
 *
 * 🔴 토큰이 **우리 앱에 발급된 것인지**부터 본다. 구글 회원 번호는 계정 단위, 애플은 개발자 팀
 *    단위라 남의 앱이 받은 토큰도 같은 회원 번호를 가리킨다 — 발급 대상을 안 보면 그 토큰으로
 *    우리 회원으로 로그인된다. 허용 목록이 비어 있으면 통과가 아니라 거부한다.
 *    - 카카오: `API_KAKAO_APP_ID`(콘솔의 숫자 앱 ID, 쉼표로 여러 개)
 *    - 구글: `API_GOOGLE_CLIENT_ID` + `API_GOOGLE_TOKEN_AUDIENCES`(앱별 클라이언트 ID)
 *    - 애플: `API_APPLE_CLIENT_IDS`(앱 번들 ID)
 *    - 네이버: 발급 대상을 알려 주는 API 가 없다. 회원 번호가 애플리케이션마다 달라
 *      남의 앱 토큰은 우리 회원과 이어지지 않는다.
 */
@Injectable()
export class SocialTokenService {
  private appleKeys: { fetchedAt: number; keys: any[] } | null = null;

  // 🔴 모듈의 JwtService 를 쓰지 않는다 — 거기에는 플랫폼 서명 비밀키가 기본값으로 걸려 있어
  //    `publicKey` 를 넘겨도 비밀키가 먼저 쓰이고, 애플 토큰(RS256)이 전부 거부된다.
  private readonly appleJwt = new JwtService({});

  constructor(private readonly authService: AuthService) {}

  async resolveProfile(
    provider: SocialProvider,
    token: { accessToken?: string; idToken?: string; name?: string },
  ): Promise<{ providerUserId: string } & Record<string, any>> {
    if (provider === SocialProvider.APPLE) {
      if (!token.idToken) throw new BadRequestException('idToken이 필요합니다.');
      return this.appleProfile(token.idToken, token.name);
    }
    const accessToken = token.accessToken;
    if (!accessToken) throw new BadRequestException('accessToken이 필요합니다.');

    try {
      if (provider === SocialProvider.KAKAO) {
        await this.assertKakaoAudience(accessToken);
        return await this.authService.getKakaoProfileByToken(accessToken);
      }
      if (provider === SocialProvider.GOOGLE) {
        await this.assertGoogleAudience(accessToken);
        return await this.authService.getGoogleProfileByToken(accessToken);
      }
      if (provider === SocialProvider.NAVER) {
        return await this.authService.getNaverProfileByToken(accessToken);
      }
    } catch (error) {
      throw this.providerError(error);
    }
    throw new BadRequestException('지원하지 않는 로그인 수단입니다.');
  }

  private async assertKakaoAudience(accessToken: string) {
    const allowed = this.requireAllowed('API_KAKAO_APP_ID');
    const info = await axios.get('https://kapi.kakao.com/v1/user/access_token_info', {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: TIMEOUT_MS,
    });
    this.assertAudience(allowed, [String(info.data?.app_id ?? '')]);
  }

  private async assertGoogleAudience(accessToken: string) {
    const allowed = [
      ...list(process.env.API_GOOGLE_CLIENT_ID),
      ...list(process.env.API_GOOGLE_TOKEN_AUDIENCES),
    ];
    if (allowed.length === 0) throw this.notConfigured();
    const info = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
      params: { access_token: accessToken },
      timeout: TIMEOUT_MS,
    });
    this.assertAudience(allowed, [String(info.data?.aud ?? '')]);
  }

  private async appleProfile(idToken: string, name?: string) {
    const allowed = this.requireAllowed('API_APPLE_CLIENT_IDS');
    let claims: Record<string, any>;
    try {
      const header = JSON.parse(
        Buffer.from(idToken.split('.')[0] ?? '', 'base64url').toString('utf8'),
      );
      const jwk = await this.appleKey(header.kid);
      claims = this.appleJwt.verify(idToken, {
        publicKey: createPublicKey({ key: jwk, format: 'jwk' })
          .export({ type: 'spki', format: 'pem' }) as string,
        algorithms: ['RS256'],
        audience: allowed as [string, ...string[]],
        issuer: 'https://appleid.apple.com',
      });
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      throw new UnauthorizedException('소셜 토큰을 확인할 수 없습니다.');
    }
    if (!claims.sub) throw new UnauthorizedException('소셜 토큰을 확인할 수 없습니다.');
    // 애플은 `email_verified` 를 불리언 또는 문자열로 준다.
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    return {
      providerUserId: String(claims.sub),
      email: verified ? claims.email : undefined,
      // 이름은 애플이 첫 로그인 때 앱에만 준다(토큰에 없다). 서비스 서버가 넘긴 값을 쓴다.
      name: typeof name === 'string' ? name.trim().slice(0, 50) || null : null,
      raw: { sub: claims.sub, email: claims.email, aud: claims.aud },
    };
  }

  private async appleKey(kid: unknown) {
    const cached = this.appleKeys;
    const fresh = cached && Date.now() - cached.fetchedAt < APPLE_KEYS_TTL_MS;
    let key = fresh ? cached.keys.find((item) => item.kid === kid) : undefined;
    if (!key) {
      // 캐시에 없는 kid 는 키 교체일 수 있으므로 한 번 새로 받는다.
      let keys: any[];
      try {
        const response = await axios.get('https://appleid.apple.com/auth/keys', {
          timeout: TIMEOUT_MS,
        });
        keys = response.data?.keys ?? [];
      } catch {
        throw new BadGatewayException('소셜 로그인 제공자에 연결할 수 없습니다.');
      }
      this.appleKeys = { fetchedAt: Date.now(), keys };
      key = keys.find((item) => item.kid === kid);
    }
    if (!key) throw new UnauthorizedException('소셜 토큰을 확인할 수 없습니다.');
    return key;
  }

  private requireAllowed(env: string): string[] {
    const allowed = list(process.env[env]);
    if (allowed.length === 0) throw this.notConfigured();
    return allowed;
  }

  private assertAudience(allowed: string[], actual: string[]) {
    if (!actual.some((value) => value && allowed.includes(value))) {
      throw new UnauthorizedException('이 서비스에 발급된 소셜 토큰이 아닙니다.');
    }
  }

  private notConfigured() {
    return new ServiceUnavailableException(
      '이 로그인 수단의 토큰 교환이 설정되지 않았습니다.',
    );
  }

  /** 제공자의 4xx 는 토큰 문제, 그 밖은 제공자 장애다. 서비스가 둘을 가려 재시도를 정한다. */
  private providerError(error: any) {
    if (!axios.isAxiosError(error)) return error;
    const status = error.response?.status;
    return status && status >= 400 && status < 500
      ? new UnauthorizedException('소셜 토큰을 확인할 수 없습니다.')
      : new BadGatewayException('소셜 로그인 제공자에 연결할 수 없습니다.');
  }
}
