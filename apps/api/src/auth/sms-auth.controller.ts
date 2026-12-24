import { Body, Controller, Get, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ApiExcludeController } from '@nestjs/swagger';
import { AuthService } from './auth.service.js';
import { SmsAuthService } from './sms-auth.service.js';
import { assertBrowserRequest, CHALLENGE_COOKIE } from './browser-request.util.js';
import { COOKIE_OPTIONS, setSessionCookies } from './session-cookie.util.js';
import { isSessionToken } from '../common/utils/session-token.util.js';
import { assertHuman, turnstileSiteKey } from './turnstile.util.js';

// 🔴 번호는 본문의 `loginPhone` 으로 받는다 — 요청 로그가 이 이름을 가린다(app.module.ts redact).
@ApiExcludeController()
@Controller('auth/sms')
export class SmsAuthController {
  constructor(
    private readonly smsAuth: SmsAuthService,
    private readonly auth: AuthService,
    private readonly jwt: JwtService,
  ) {}

  @Get('status')
  status(@Res({ passthrough: true }) res: any) {
    res.setHeader('Cache-Control', 'no-store');
    return { enabled: this.smsAuth.isConfigured(), turnstileSiteKey: turnstileSiteKey() };
  }

  @Post('request')
  async request(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    assertBrowserRequest(req, res);
    await assertHuman(body?.turnstileToken, 'sms-login');
    const { binding, ...result } = await this.smsAuth.requestCode(body?.loginPhone, req.ip);
    res.cookie('sms_login_challenge', binding, CHALLENGE_COOKIE);
    return result;
  }

  @Post('verify')
  async verify(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    assertBrowserRequest(req, res);
    const phone = await this.smsAuth.verifyCode(body || {}, req.cookies?.sms_login_challenge, req.ip);
    res.clearCookie('sms_login_challenge', COOKIE_OPTIONS);
    setSessionCookies(res, await this.auth.createPhoneSession(phone));
    return { message: '로그인되었습니다.' };
  }

  // 로그인한 회원의 번호 변경. 문자가 유일한 로그인 수단인 회원은 이 길로만 번호를 바꾼다(updateProfile).
  @Post('link/request')
  async requestLink(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    assertBrowserRequest(req, res);
    const userId = this.sessionUserId(req);
    await assertHuman(body?.turnstileToken, 'sms-link');
    const { binding, ...result } = await this.smsAuth.requestCode(body?.loginPhone, req.ip, undefined, userId);
    res.cookie('sms_link_challenge', binding, CHALLENGE_COOKIE);
    return result;
  }

  @Post('link/verify')
  async verifyLink(@Body() body: any, @Req() req: any, @Res({ passthrough: true }) res: any) {
    assertBrowserRequest(req, res);
    const userId = this.sessionUserId(req);
    const phone = await this.smsAuth.verifyCode(body || {}, req.cookies?.sms_link_challenge, req.ip, undefined, userId);
    res.clearCookie('sms_link_challenge', COOKIE_OPTIONS);
    await this.auth.changeVerifiedPhone(userId, phone);
    return { message: '전화번호를 변경했습니다.' };
  }

  private sessionUserId(req: any): string {
    try {
      const payload = this.jwt.verify(req.cookies?.access_token);
      if (isSessionToken(payload)) return payload.sub;
    } catch {}
    throw new UnauthorizedException('로그인이 필요합니다.');
  }
}
