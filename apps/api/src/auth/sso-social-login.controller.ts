import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Post,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthService } from './auth.service.js';
import { OauthClient } from './entities/oauth-client.entity.js';
import { SocialProvider } from './entities/user-social-account.entity.js';
import { authenticateServiceClient } from './service-client-auth.js';
import { SocialTokenService } from './social-token.service.js';

const PROVIDERS = [
  SocialProvider.KAKAO,
  SocialProvider.NAVER,
  SocialProvider.GOOGLE,
  SocialProvider.APPLE,
];

/**
 * 토큰 교환 로그인 — 앱의 네이티브 SDK 로그인을 플랫폼 회원으로 잇는다.
 *
 * `POST /sso/social-login` (서비스 Basic 인증)
 * 본문: `{ provider, accessToken }` (카카오·네이버·구글) 또는 `{ provider: 'apple', idToken, name? }`
 * 응답: `{ sub, ...동의 범위의 프로필 }` — `/auth/userinfo` 와 같은 클레임 규칙.
 * 플랫폼 토큰은 내주지 않는다. 서비스는 `sub` 로 자기 회원을 찾아 자기 세션을 만든다.
 */
@ApiExcludeController()
@Controller('sso/social-login')
export class SsoSocialLoginController {
  constructor(
    @InjectRepository(OauthClient)
    private readonly clients: Repository<OauthClient>,
    private readonly authService: AuthService,
    private readonly socialTokens: SocialTokenService,
  ) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async login(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown> | undefined,
  ) {
    const { client, provider, profile } = await this.verifyToken(authorization, body);
    return this.authService.loginWithSocialProfile(client, provider, profile);
  }

  /**
   * 소셜 토큰의 주인이 이 서비스의 회원인지 조회만 한다. 회원·연결·동의를 만들거나 고치지 않는다.
   *
   * `POST /sso/social-login/resolve` 인증·본문·토큰 검증은 위 로그인과 같다. 응답: `{ sub }`.
   * 연결된 회원이 없거나 이 서비스에 살아 있는 동의가 없으면 `{ sub: null }` — 둘을 구분해 주지 않는다.
   */
  @Post('resolve')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async resolve(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown> | undefined,
  ) {
    const { client, provider, profile } = await this.verifyToken(authorization, body);
    return {
      sub: await this.authService.findSocialMember(client, provider, profile.providerUserId),
    };
  }

  /** 서비스 인증과 제공자 토큰 확인 — 로그인과 조회가 같은 규칙을 쓴다. */
  private async verifyToken(
    authorization: string | undefined,
    body: Record<string, unknown> | undefined,
  ) {
    const client = await authenticateServiceClient(this.clients, authorization);
    const provider = PROVIDERS.find((value) => value === body?.provider);
    if (!provider) throw new BadRequestException('지원하지 않는 로그인 수단입니다.');
    const text = (value: unknown) =>
      typeof value === 'string' && value.length > 0 && value.length <= 8192
        ? value
        : undefined;

    const profile = await this.socialTokens.resolveProfile(provider, {
      accessToken: text(body?.accessToken),
      idToken: text(body?.idToken),
      name: text(body?.name),
    });
    return { client, provider, profile };
  }

  /**
   * 로그인한 회원에게 소셜 계정을 추가로 잇는다 — 내 정보 화면 "연결"의 서비스 서버용 경로.
   *
   * `POST /sso/social-login/link` 본문: `{ sub, provider, accessToken | idToken }`
   * 서비스가 자기 화면에서 이미 로그인시킨 회원(`sub`)에 대해서만 부른다. 웹 인증 흐름이 없는
   * 애플은 이 경로로만 기존 회원에 붙는다. 규칙은 웹 연결과 같다(다른 회원의 수단이면 409).
   */
  @Post('link')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async link(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown> | undefined,
  ) {
    const client = await authenticateServiceClient(this.clients, authorization);
    const provider = PROVIDERS.find((value) => value === body?.provider);
    if (!provider) throw new BadRequestException('지원하지 않는 로그인 수단입니다.');
    const sub = body?.sub;
    if (typeof sub !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub)) {
      throw new BadRequestException('회원 번호(sub)가 필요합니다.');
    }
    const text = (value: unknown) =>
      typeof value === 'string' && value.length > 0 && value.length <= 8192
        ? value
        : undefined;

    // 회원이 이 서비스의 회원인지 먼저 본다 — 제공자 호출보다 앞에 둔다.
    await this.authService.assertClientMember(client, sub);
    const profile = await this.socialTokens.resolveProfile(provider, {
      accessToken: text(body?.accessToken),
      idToken: text(body?.idToken),
    });
    await this.authService.linkSocialAccount(sub, provider, profile);
    return { sub, provider };
  }

  /**
   * 서비스 화면에서 회원이 소셜 연동을 해제했을 때 플랫폼의 그 수단도 지운다.
   *
   * `POST /sso/social-login/unlink` 본문: `{ sub, provider }`
   * 마지막 로그인 수단이면 400 으로 거절한다(내 정보 화면의 해제와 같은 규칙). 연결돼 있지 않으면 그대로 성공.
   */
  @Post('unlink')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async unlink(
    @Headers('authorization') authorization: string | undefined,
    @Body() body: Record<string, unknown> | undefined,
  ) {
    const client = await authenticateServiceClient(this.clients, authorization);
    const provider = PROVIDERS.find((value) => value === body?.provider);
    if (!provider) throw new BadRequestException('지원하지 않는 로그인 수단입니다.');
    const sub = body?.sub;
    if (typeof sub !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub)) {
      throw new BadRequestException('회원 번호(sub)가 필요합니다.');
    }
    await this.authService.assertClientMember(client, sub);
    await this.authService.unlinkSocialAccount(sub, provider);
    return { sub, provider };
  }
}
