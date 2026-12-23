import { Body, Controller, Get, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { AuthService } from './auth.service.js';
import { SmsAuthService } from './sms-auth.service.js';
import { assertBrowserRequest, CHALLENGE_COOKIE } from './browser-request.util.js';
import { COOKIE_OPTIONS, setSessionCookies } from './session-cookie.util.js';
import { assertHuman, turnstileSiteKey } from './turnstile.util.js';

// 🔴 번호는 본문의 `loginPhone` 으로 받는다 — 요청 로그가 이 이름을 가린다(app.module.ts redact).
@ApiExcludeController()
@Controller('auth/sms')
export class SmsAuthController {
  constructor(
    private readonly smsAuth: SmsAuthService,
    private readonly auth: AuthService,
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
}
