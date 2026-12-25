import {
  Controller,
  HttpCode,
  Post,
  Body,
  Get,
  Req,
  Res,
  UnauthorizedException,
  ForbiddenException,
  Query,
  Headers,
  Param,
  BadRequestException,
  Patch,
  Delete,
} from '@nestjs/common';
import {
  ApiBody,
  ApiExcludeEndpoint,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { ACCOUNT_EXISTS, AuthService } from './auth.service.js';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OauthClient } from './entities/oauth-client.entity.js';
import {
  SsoClientInfoResponseDto,
  SsoTokenRequestDto,
  SsoTokenResponseDto,
  SsoUserinfoResponseDto,
} from './dto/sso.dto.js';
import { SocialProvider } from './entities/user-social-account.entity.js';
import { CONFIG } from '../common/constants.js';
import {
  isSessionToken,
  type AccessTokenPayload,
} from '../common/utils/session-token.util.js';
import { resolveApiBaseUrl } from '../common/utils/request-url.util.js';
import { serviceIconOf } from './service-icon.util.js';
import { resolvePostLogoutRedirect } from './post-logout-redirect.util.js';
import { COOKIE_OPTIONS, setSessionCookies } from './session-cookie.util.js';
import { consumeSocialState, issueSocialState, startedLoginUrl } from './social-state.util.js';
import { LegalConsentsService } from '../legal/legal-consents.service.js';


// 내 정보 화면에서 추가로 이을 수 있는 수단(웹 인증 흐름이 있는 것).
// 애플은 웹 인증 설정이 없어 앱 로그인으로만 생긴다.
const LINKABLE_PROVIDERS = [SocialProvider.KAKAO, SocialProvider.NAVER, SocialProvider.GOOGLE];
const SOCIAL_LINK_COOKIE = 'social_link';
const SOCIAL_LINK_TYPE = 'social-link';

// SSO(OAuth2) 엔드포인트 4개만 문서에 노출한다.
// 플랫폼 자체 로그인(소셜/전화 인증·세션 관리)은 @ApiExcludeEndpoint로 제외.
@ApiTags('통합 로그인(SSO)')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly jwtService: JwtService,
    @InjectRepository(OauthClient)
    private readonly oauthClientRepo: Repository<OauthClient>,
    private readonly legalConsents: LegalConsentsService,
  ) {}

  // --- OIDC Standard Endpoints ---

  @Get('authorize')
  @ApiOperation({
    summary: 'SSO 로그인 시작 (인가 코드 발급)',
    description:
      '사용자 브라우저를 이 주소로 리다이렉트하세요. 플랫폼 미로그인 상태면 로그인 페이지를 거친 뒤, ' +
      '`redirect_uri?code=...&state=...`로 복귀합니다. 코드는 5분 만료·1회용입니다. ' +
      '`state`는 그대로 되돌려주므로 CSRF 방지 검증은 호출 서비스 책임입니다.',
  })
  @ApiQuery({ name: 'client_id', description: '발급받은 클라이언트 ID' })
  @ApiQuery({
    name: 'redirect_uri',
    description: '사전 등록된 콜백 URL (미등록 시 거부)',
  })
  @ApiQuery({
    name: 'response_type',
    description: '고정값 code',
    enum: ['code'],
  })
  @ApiQuery({
    name: 'scope',
    description: '공백 구분 scope 목록 (openid profile email phone address)',
    example: 'openid profile email',
  })
  @ApiQuery({ name: 'state', description: 'CSRF 방지용 임의 값 (그대로 반환)' })
  @ApiQuery({
    name: 'nonce',
    required: false,
    description: '재전송 방지용 임의 값. 보내면 id_token 의 `nonce` 클레임으로 그대로 돌려줍니다',
  })
  @ApiResponse({
    status: 302,
    description: '로그인 페이지 또는 redirect_uri(code, state 포함)로 리다이렉트',
  })
  async authorize(
    @Query('client_id') clientId: string,
    @Query('redirect_uri') redirectUri: string,
    @Query('response_type') responseType: string,
    @Query('scope') scope: string,
    @Query('state') state: string,
    @Query('nonce') nonce: string | undefined,
    @Req() req: any,
    @Res() res: any,
  ) {
    if (responseType !== 'code')
      throw new BadRequestException('Unsupported response type');

    // 🔴 세션은 access_token 쿠키가 들고 있다. 이 파일의 다른 12개 엔드포인트가 전부
    //    그렇게 읽는데 여기만 존재하지 않는 `user_id` 쿠키를 보고 있었다 —
    //    아무도 굽지 않는 쿠키라 authorize 가 «항상 미로그인»으로 판정했고,
    //    /login 은 이미 로그인된 것을 보고 authorize 로 되돌려 보내서
    //    무한 리다이렉트가 났다(2026-08-29, SSO 첫 연동에서 드러남).
    // 만료·위조된 토큰은 미로그인과 같이 다룬다 → 아래에서 로그인 화면으로 보낸다
    const userId = this.optionalSessionUserId(req) ?? null;

    if (!userId) {
      const loginUrl = new URL(`${CONFIG.WEB_URL}/login`);
      loginUrl.searchParams.set('client_id', clientId);
      loginUrl.searchParams.set('redirect_uri', redirectUri);
      loginUrl.searchParams.set('scope', scope);
      loginUrl.searchParams.set('state', state);
      if (nonce) loginUrl.searchParams.set('nonce', nonce);
      return res.redirect(loginUrl.toString());
    }

    // 마케팅 수신 동의 관문. 수신 동의를 받는 서비스인데 아직 한 번도 묻지 않았으면 동의 화면을 먼저 거친다.
    // 처음 연결할 때 한 번이고(거절도 답이다), 화면이 답을 적은 뒤 이 주소로 되돌아온다.
    // 약관·방침은 묻지 않는다 — 동의하지 않으면 쓸 수 없는 것이라 가입·이용이 곧 동의다.
    // 🔴 autoGrant 와 무관하다 — autoGrant 는 «정보 제공 범위» 동의를 생략하는 것이다.
    if (await this.legalConsents.marketingPromptFor(userId, clientId)) {
      const consentUrl = new URL(`${CONFIG.WEB_URL}/consent`);
      consentUrl.searchParams.set('client_id', clientId);
      consentUrl.searchParams.set('redirect_uri', redirectUri);
      consentUrl.searchParams.set('scope', scope);
      consentUrl.searchParams.set('state', state);
      if (nonce) consentUrl.searchParams.set('nonce', nonce);
      return res.redirect(consentUrl.toString());
    }

    let code: string;
    try {
      code = await this.authService.authorize({
        clientId,
        redirectUri,
        scope,
        userId,
        nonce,
      });
    } catch (error) {
      // 통과 요건(서비스 관리자)을 못 채운 회원. 브라우저 흐름이라 JSON 오류 대신 안내 화면으로 보낸다.
      // 서비스로 되돌려보내지 않는다 — 기성 도구는 사유 없는 오류 화면만 띄운다.
      if (!(error instanceof ForbiddenException)) throw error;
      const deniedUrl = new URL(`${CONFIG.WEB_URL}/denied`);
      deniedUrl.searchParams.set('client_id', clientId);
      return res.redirect(deniedUrl.toString());
    }
    // 🔴 state 는 인코딩해서 돌려준다. 쿼리로 받을 때 이미 디코딩된 값이라 그대로 붙이면
    //    `+`·`=`·`&` 가 든 state(기성 OIDC 클라이언트가 흔히 쓴다)가 깨져 서비스 쪽 검증이 실패한다.
    const back =
      `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}code=${code}` +
      (state === undefined ? '' : `&state=${encodeURIComponent(state)}`);
    return res.redirect(back);
  }

  @Post('token')
  // 표준(RFC 6749 5.1)은 200 이다 — Nest 의 POST 기본값 201 을 그대로 두지 않는다.
  @HttpCode(200)
  @ApiOperation({
    summary: 'SSO 토큰 교환 (인가 코드 → 토큰)',
    description:
      '`client_secret`이 필요하므로 반드시 서비스 백엔드에서 호출하세요. ' +
      '본문은 JSON 과 `application/x-www-form-urlencoded` 를 모두 받고, 클라이언트 인증은 ' +
      '본문의 `client_id`·`client_secret` 또는 `Authorization: Basic` 헤더로 합니다. ' +
      '응답에는 camelCase(accessToken)와 OAuth2 표준 snake_case(access_token) 키가 함께 들어 있습니다.',
  })
  @ApiBody({ type: SsoTokenRequestDto })
  @ApiOkResponse({ type: SsoTokenResponseDto })
  async token(
    @Body('grant_type') grantType: string,
    @Body('code') code: string,
    @Body('client_id') clientId: string,
    @Body('client_secret') clientSecret: string,
    @Body('redirect_uri') redirectUri: string,
    @Body('refresh_token') refreshToken: string,
    @Headers('authorization') authorization?: string,
  ) {
    // 기성 OIDC 클라이언트는 자격 증명을 본문 대신 Basic 헤더로 보내기도 한다(RFC 6749 2.3.1).
    // 본문에 있으면 본문이 우선이다 — 기존 연동 서비스는 전부 본문으로 보낸다.
    if (!clientSecret && authorization?.startsWith('Basic ')) {
      const credentials = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const separator = credentials.indexOf(':');
      if (separator > 0) {
        clientId = credentials.slice(0, separator);
        clientSecret = credentials.slice(separator + 1);
      }
    }
    // 연동 서비스가 사용자 자격을 이어 가는 길. 액세스 토큰이 15분이라 이게 없으면
    // 로그인 15분 뒤부터 그 서비스는 사용자 토큰이 필요한 API 를 전부 잃는다.
    if (grantType === 'refresh_token') {
      return this.withStandardTokenKeys(
        await this.authService.refreshSsoToken(
          refreshToken,
          clientId,
          clientSecret,
        ),
      );
    }
    if (grantType !== 'authorization_code')
      throw new BadRequestException('Unsupported grant type');
    return this.withStandardTokenKeys(
      await this.authService.exchangeCode(
        code,
        clientId,
        clientSecret,
        redirectUri,
      ),
    );
  }

  /**
   * 토큰 응답에 OAuth2 표준 키를 덧붙인다(RFC 6749 5.1, OIDC Core 3.1.3.3).
   * 기존 연동 서비스가 읽는 camelCase 키는 그대로 두고, 표준을 전제한 기성 클라이언트가
   * 읽을 snake_case 키를 같은 값으로 함께 싣는다.
   */
  private withStandardTokenKeys(tokens: {
    accessToken: string;
    refreshToken: string;
    idToken?: string;
  }) {
    return {
      ...tokens,
      access_token: tokens.accessToken,
      token_type: 'Bearer',
      expires_in: 15 * 60, // issueAccessToken 의 수명과 같다
      refresh_token: tokens.refreshToken,
      ...(tokens.idToken ? { id_token: tokens.idToken } : {}),
    };
  }

  @Get('userinfo')
  @ApiOperation({
    summary: 'SSO 사용자 정보 조회',
    description:
      '토큰 교환으로 받은 accessToken을 `Authorization: Bearer {accessToken}` 헤더로 전달하세요. ' +
      '(API 키가 아닌 SSO 액세스 토큰입니다)',
  })
  @ApiOkResponse({ type: SsoUserinfoResponseDto })
  async userinfo(@Req() req: any) {
    const authHeader = req.headers.authorization;
    if (!authHeader) throw new UnauthorizedException('Missing access token');

    const token = authHeader.replace('Bearer ', '');
    let payload: AccessTokenPayload;
    try {
      payload = this.jwtService.verify(token);
    } catch {
      throw new UnauthorizedException('Invalid access token');
    }

    // scope 만큼만 내려준다. 서비스 관리자 여부(isServiceAdmin)는 토큰의 aud 기준이다.
    const userinfo = await this.authService.getUserinfo(payload);
    // 그 서비스(aud)의 마케팅 수신 동의. 한 번도 답하지 않았으면 null 이다
    const marketing = payload.aud
      ? await this.legalConsents.marketingState(payload.sub, payload.aud)
      : null;
    return { ...userinfo, marketingAgreed: marketing?.agreed ?? null };
  }

  @Get('client/:clientId')
  @ApiOperation({
    summary: 'SSO 클라이언트 공개 정보 조회',
    description: '로그인 화면 브랜딩(로고·색상·테마)과 허용 scope를 조회합니다.',
  })
  @ApiParam({ name: 'clientId', description: '클라이언트 ID' })
  @ApiOkResponse({ type: SsoClientInfoResponseDto })
  async getClientInfo(@Param('clientId') clientId: string) {
    const client = await this.oauthClientRepo.findOne({
      where: { clientId },
      select: [
        'clientId',
        'clientName',
        'logoUrl',
        'primaryColor',
        'themeConfig',
        'allowedScopes',
      ],
    });
    if (!client) throw new BadRequestException('Client not found');
    return client;
  }

  /** 로그인·내 정보 화면의 서비스 로고. 등록한 로고 → 서비스 파비콘 → 파란대나무숲 CI 순서로 보낸다 */
  @Get('client/:clientId/logo')
  @ApiExcludeEndpoint()
  async getClientLogo(@Param('clientId') clientId: string, @Res() res: any) {
    const client = await this.oauthClientRepo.findOneBy({ clientId });
    const logo =
      client && (client.logoUrl || (await serviceIconOf(client.redirectUris ?? [])));
    res.setHeader('Cache-Control', `public, max-age=${logo ? 3600 : 300}`);
    return res.redirect(logo || `${CONFIG.WEB_URL}/favicon.svg`);
  }

  /**
   * 쿠키 세션에서 사용자 id 를 꺼낸다.
   *
   * SSO 액세스 토큰은 쿠키로 실려 와도 거부한다 — 연동 서비스가 토큰 교환으로 받은 토큰으로
   * 본인 전용 API(프로필 전체·연동 해제·결제)를 호출하면 scope 동의가 무의미해진다.
   * 만료·위조 토큰은 401 이다(예전엔 verify 가 그대로 던져 500 이 나갔고, 웹의 자동 갱신은
   * 401 에서만 동작하므로 세션이 끊긴 채 복구되지 않았다).
   */
  private sessionUserId(req: any): string {
    const userId = this.optionalSessionUserId(req);
    if (!userId) throw new UnauthorizedException('로그인이 필요합니다.');
    return userId;
  }

  /** 로그인 상태면 사용자 id, 아니면 undefined. 실패를 예외로 만들지 않는다. */
  private optionalSessionUserId(req: any): string | undefined {
    const token = req.cookies?.access_token;
    if (!token) return undefined;
    try {
      const payload = this.jwtService.verify(token);
      return isSessionToken(payload) ? payload.sub : undefined;
    } catch {
      return undefined;
    }
  }

  // --- Profile & Grant Management ---

  @ApiExcludeEndpoint()
  @Get('me')
  async getMe(@Req() req: any) {
    const userId = this.sessionUserId(req);
    return this.authService.getMyProfile(userId);
  }

  @ApiExcludeEndpoint()
  @Patch('me')
  async updateMe(@Req() req: any, @Body() data: any) {
    const userId = this.sessionUserId(req);
    return this.authService.updateProfile(userId, data);
  }

  @ApiExcludeEndpoint()
  @Get('social')
  async getSocialAccounts(@Req() req: any) {
    const userId = this.sessionUserId(req);
    return this.authService.getSocialAccounts(userId);
  }

  /**
   * 소셜 계정 추가 연결을 시작한다. 이 브라우저에 5분짜리 표식 쿠키를 심고, 웹이 이어서
   * 평소 소셜 로그인 주소로 이동하면 콜백이 표식을 보고 로그인 대신 연결로 처리한다.
   * 표식에는 `sub` 가 없어 세션 토큰으로 쓰일 수 없다.
   */
  @ApiExcludeEndpoint()
  @Post('social/link/:provider')
  startSocialLink(
    @Req() req: any,
    @Param('provider') provider: string,
    @Res({ passthrough: true }) res: any,
  ) {
    const userId = this.sessionUserId(req);
    if (!LINKABLE_PROVIDERS.includes(provider as SocialProvider)) {
      throw new BadRequestException('연결할 수 없는 로그인 수단입니다.');
    }
    const marker = this.jwtService.sign(
      { typ: SOCIAL_LINK_TYPE, uid: userId, provider },
      { expiresIn: '5m' },
    );
    res.cookie(SOCIAL_LINK_COOKIE, marker, { ...COOKIE_OPTIONS, maxAge: 5 * 60 * 1000 });
    return { provider };
  }

  /**
   * 콜백이 연결 요청인지 확인하고, 맞으면 연결한 뒤 내 정보 화면으로 돌려보낸다.
   * 연결 요청이 아니면 false — 호출부가 평소 로그인을 이어간다.
   */
  private async handleSocialLink(
    req: any,
    res: any,
    provider: SocialProvider,
    profile: { providerUserId: string } & Record<string, any>,
  ): Promise<boolean> {
    const marker = req.cookies?.[SOCIAL_LINK_COOKIE];
    if (!marker) return false;
    res.clearCookie(SOCIAL_LINK_COOKIE, COOKIE_OPTIONS);

    let payload: any;
    try {
      payload = this.jwtService.verify(marker);
    } catch {
      return false;
    }
    if (payload?.typ !== SOCIAL_LINK_TYPE || payload.provider !== provider || !payload.uid) {
      return false;
    }
    // 그 사이 다른 회원으로 바뀐 브라우저면 연결하지 않는다.
    const sessionUserId = this.optionalSessionUserId(req);
    if (sessionUserId && sessionUserId !== payload.uid) return false;

    const target = new URL(`${CONFIG.WEB_URL}/profile`);
    try {
      await this.authService.linkSocialAccount(payload.uid, provider, profile);
      target.searchParams.set('social_linked', provider);
    } catch (error: any) {
      const status = typeof error?.getStatus === 'function' ? error.getStatus() : 500;
      if (status >= 500) throw error;
      target.searchParams.set('social_error', error.message);
    }
    res.redirect(target.toString());
    return true;
  }

  @ApiExcludeEndpoint()
  @Delete('social/:provider')
  async unlinkSocial(@Req() req: any, @Param('provider') provider: any) {
    const userId = this.sessionUserId(req);
    return this.authService.unlinkSocialAccount(userId, provider);
  }

  @ApiExcludeEndpoint()
  @Get('grants')
  async getGrants(@Req() req: any) {
    const userId = this.sessionUserId(req);
    return this.authService.getGrants(userId);
  }

  @ApiExcludeEndpoint()
  @Delete('grants/:clientId')
  async revokeGrant(@Req() req: any, @Param('clientId') clientId: string) {
    const userId = this.sessionUserId(req);
    return this.authService.revokeGrant(userId, clientId);
  }

  // --- Actual Social Login Implementation ---

  // 로그인을 시작한 요청의 오리진을 기준으로 기본 리다이렉트 주소를 만든다.
  // (OAuth 콜백 시점에는 원래 오리진을 알 수 없으므로 시작 시점에 잡아 전파한다.)
  private resolveDefaultRedirect(req: any): string {
    const referer = req.headers?.referer;
    const origin =
      req.headers?.origin ||
      (referer ? new URL(referer).origin : '') ||
      CONFIG.WEB_URL;
    return `${origin}/profile`;
  }

  private beginSocialLogin(
    req: any,
    res: any,
    provider: SocialProvider,
    redirect?: string,
  ): string {
    return issueSocialState(
      this.jwtService,
      req,
      res,
      provider,
      redirect || this.resolveDefaultRedirect(req),
    );
  }

  /**
   * 소셜 로그인 회원을 찾거나 만든다. 이미 가입한 사람이면 로그인 화면으로 돌려보내고 null.
   * SSO 파라미터를 잃지 않게 시작한 로그인 화면으로 보내며, 주소에는 문구가 아니라 수단 이름만 싣는다.
   */
  private async socialUserOrNotice(
    res: any,
    provider: SocialProvider,
    profile: { providerUserId: string } & Record<string, any>,
    finalRedirect: string,
  ) {
    try {
      return await this.authService.findOrCreateSocialUser(provider, profile.providerUserId, profile);
    } catch (error: any) {
      const detail = error instanceof BadRequestException ? (error.getResponse() as any) : null;
      if (detail?.code !== ACCOUNT_EXISTS) throw error;
      const started = new URL(finalRedirect);
      const target = started.pathname === '/login' ? started : new URL(`${CONFIG.WEB_URL}/login`);
      target.searchParams.set('social_error', 'exists');
      target.searchParams.set('methods', detail.methods.join(','));
      res.redirect(target.toString());
      return null;
    }
  }

  /** 이 브라우저가 시작하지 않았거나 10분이 지난 콜백. 로그인시키지 않고, SSO 파라미터를 지닌 채 다시 시작하게 한다. */
  private socialStateExpired(req: any, res: any) {
    const target = startedLoginUrl(this.jwtService, req) ?? new URL(`${CONFIG.WEB_URL}/login`);
    target.searchParams.set('social_error', 'expired');
    return res.redirect(target.toString());
  }


  @ApiExcludeEndpoint()
  @Get('kakao')
  async kakaoLogin(
    @Res() res: any,
    @Req() req: any,
    @Query('redirect') redirect?: string,
  ) {
    const callbackUrl = encodeURIComponent(
      `${resolveApiBaseUrl(req)}/auth/kakao/callback`,
    );
    const state = this.beginSocialLogin(req, res, SocialProvider.KAKAO, redirect);
    const kakaoAuthUrl = `https://kauth.kakao.com/oauth/authorize?client_id=${CONFIG.KAKAO.CLIENT_ID}&redirect_uri=${callbackUrl}&response_type=code&state=${state}`;
    return res.redirect(kakaoAuthUrl);
  }

  @ApiExcludeEndpoint()
  @Get('kakao/callback')
  async kakaoCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const finalRedirect = consumeSocialState(this.jwtService, req, res, SocialProvider.KAKAO, state);
    if (!finalRedirect) return this.socialStateExpired(req, res);
    const callbackUrl = `${resolveApiBaseUrl(req)}/auth/kakao/callback`;

    const profile = await this.authService.getKakaoProfile(code, callbackUrl);
    if (await this.handleSocialLink(req, res, SocialProvider.KAKAO, profile)) return;
    const user = await this.socialUserOrNotice(res, SocialProvider.KAKAO, profile, finalRedirect);
    if (!user) return;

    const accessToken = this.jwtService.sign(
      { sub: user.id },
      { expiresIn: '15m' },
    );
    const refreshToken = await (this.authService as any).issueRefreshToken(
      user.id,
    );

    res.cookie('access_token', accessToken, {
      ...COOKIE_OPTIONS,
      maxAge: 15 * 60 * 1000,
    });
    res.cookie('refresh_token', refreshToken, {
      ...COOKIE_OPTIONS,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    return res.redirect(finalRedirect);
  }

  @ApiExcludeEndpoint()
  @Get('naver')
  async naverLogin(
    @Res() res: any,
    @Req() req: any,
    @Query('redirect') redirect?: string,
  ) {
    const state = this.beginSocialLogin(req, res, SocialProvider.NAVER, redirect);
    const callbackUrl = encodeURIComponent(
      `${resolveApiBaseUrl(req)}/auth/naver/callback`,
    );
    const naverAuthUrl = `https://nid.naver.com/oauth2.0/authorize?client_id=${CONFIG.NAVER.CLIENT_ID}&redirect_uri=${callbackUrl}&response_type=code&state=${state}`;
    return res.redirect(naverAuthUrl);
  }

  @ApiExcludeEndpoint()
  @Get('naver/callback')
  async naverCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const finalRedirect = consumeSocialState(this.jwtService, req, res, SocialProvider.NAVER, state);
    if (!finalRedirect) return this.socialStateExpired(req, res);
    const profile = await this.authService.getNaverProfile(code, state);
    if (await this.handleSocialLink(req, res, SocialProvider.NAVER, profile)) return;
    const user = await this.socialUserOrNotice(res, SocialProvider.NAVER, profile, finalRedirect);
    if (!user) return;

    const accessToken = this.jwtService.sign(
      { sub: user.id },
      { expiresIn: '15m' },
    );
    const refreshToken = await (this.authService as any).issueRefreshToken(
      user.id,
    );

    res.cookie('access_token', accessToken, {
      ...COOKIE_OPTIONS,
      maxAge: 15 * 60 * 1000,
    });
    res.cookie('refresh_token', refreshToken, {
      ...COOKIE_OPTIONS,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    return res.redirect(finalRedirect);
  }

  @ApiExcludeEndpoint()
  @Get('google')
  async googleLogin(
    @Res() res: any,
    @Req() req: any,
    @Query('redirect') redirect?: string,
  ) {
    const state = this.beginSocialLogin(req, res, SocialProvider.GOOGLE, redirect);
    const callbackUrl = encodeURIComponent(
      `${resolveApiBaseUrl(req)}/auth/google/callback`,
    );
    const googleAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${CONFIG.GOOGLE.CLIENT_ID}&redirect_uri=${callbackUrl}&response_type=code&scope=openid%20profile%20email&state=${state}`;
    return res.redirect(googleAuthUrl);
  }

  @ApiExcludeEndpoint()
  @Get('google/callback')
  async googleCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const finalRedirect = consumeSocialState(this.jwtService, req, res, SocialProvider.GOOGLE, state);
    if (!finalRedirect) return this.socialStateExpired(req, res);
    const callbackUrl = `${resolveApiBaseUrl(req)}/auth/google/callback`;

    const profile = await this.authService.getGoogleProfile(code, callbackUrl);
    if (await this.handleSocialLink(req, res, SocialProvider.GOOGLE, profile)) return;
    const user = await this.socialUserOrNotice(res, SocialProvider.GOOGLE, profile, finalRedirect);
    if (!user) return;

    const accessToken = this.jwtService.sign(
      { sub: user.id },
      { expiresIn: '15m' },
    );
    const refreshToken = await (this.authService as any).issueRefreshToken(
      user.id,
    );

    res.cookie('access_token', accessToken, {
      ...COOKIE_OPTIONS,
      maxAge: 15 * 60 * 1000,
    });
    res.cookie('refresh_token', refreshToken, {
      ...COOKIE_OPTIONS,
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });

    return res.redirect(finalRedirect);
  }

  @ApiExcludeEndpoint()
  @Post('refresh')
  async refresh(@Req() req: any, @Res({ passthrough: true }) res: any) {
    const token = req.cookies?.refresh_token;
    if (!token) throw new UnauthorizedException('리프레시 토큰이 없습니다.');

    setSessionCookies(res, await this.authService.refresh(token));

    return { message: '토큰이 갱신되었습니다.' };
  }

  @ApiExcludeEndpoint()
  @Post('logout')
  async logout(@Req() req: any, @Res({ passthrough: true }) res: any) {
    await this.endSession(req, res);
    return { message: '로그아웃되었습니다.' };
  }

  /**
   * 브라우저 공동 로그아웃(OIDC RP-Initiated Logout 의 자리). 연동 서비스가 자기 세션을 끝낸 뒤
   * 브라우저를 여기로 보내면 플랫폼 세션도 끝내고 서비스로 되돌려보낸다. 세션이 없어도 되돌려보낸다.
   * 🔴 돌아갈 주소를 먼저 확인한다 — 등록되지 않은 곳이면 세션도 건드리지 않는다.
   */
  @ApiExcludeEndpoint()
  @Get('logout')
  async logoutAndReturn(
    @Query('client_id') clientId: unknown,
    @Query('post_logout_redirect_uri') redirectUri: unknown,
    @Query('state') state: unknown,
    @Req() req: any,
    @Res() res: any,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const client = typeof clientId === 'string' && clientId
      ? await this.oauthClientRepo.findOneBy({ clientId })
      : null;
    const target = client && resolvePostLogoutRedirect(client.redirectUris, redirectUri, state);
    if (!target) throw new BadRequestException('허용되지 않은 로그아웃 요청입니다.');
    await this.endSession(req, res);
    return res.redirect(target);
  }

  /** 이 브라우저의 플랫폼 세션을 끝낸다. */
  private async endSession(req: any, res: any) {
    const token = req.cookies?.refresh_token;
    if (token) await this.authService.revokeRefreshToken(token);

    res.clearCookie('access_token', COOKIE_OPTIONS);
    res.clearCookie('refresh_token', COOKIE_OPTIONS);
    res.clearCookie(SOCIAL_LINK_COOKIE, COOKIE_OPTIONS);
  }
}
