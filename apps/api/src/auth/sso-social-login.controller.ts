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
    return this.authService.loginWithSocialProfile(client, provider, profile);
  }
}
