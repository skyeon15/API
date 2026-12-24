import { BadRequestException, Body, Controller, Header, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { isIP } from 'node:net';
import { Repository } from 'typeorm';
import { AuthService } from './auth.service.js';
import { OauthClient } from './entities/oauth-client.entity.js';
import { authenticateServiceClient } from './service-client-auth.js';
import { SmsAuthService } from './sms-auth.service.js';

type Payload = Record<string, unknown> | undefined;

/** 가입 때 받는 값. 가입표를 쓰기 전에 확인해 오타 하나로 표를 날리지 않게 한다. */
function signupProfile(body: Payload) {
  const name = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 50) throw new BadRequestException('이름을 확인해주세요.');
  const birthDate = body?.birthDate;
  if (birthDate === undefined || birthDate === null || birthDate === '') return { name };
  const parsed = typeof birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(birthDate)
    ? new Date(`${birthDate}T00:00:00Z`) : null;
  // 2월 30일처럼 없는 날짜는 다른 날로 밀리거나 Invalid Date 가 된다
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.getTime() > Date.now() ||
    parsed.toISOString().slice(0, 10) !== birthDate) {
    throw new BadRequestException('생년월일을 확인해주세요.');
  }
  return { name, birthDate: birthDate as string };
}

/**
 * 서비스 서버용 휴대폰 문자 로그인 — 앱의 네이티브 화면처럼 `/login` 을 띄울 수 없는 곳에서 쓴다.
 * 서비스 Basic 인증 + autoGrant. 코드·한도·회원 규칙은 웹 문자 로그인(`/auth/sms`)과 같다.
 * 사람 확인(Turnstile)은 서비스가 하고 넘긴다. 플랫폼 토큰은 내주지 않는다.
 *
 * 🔴 `binding`·`signupTicket`·번호·코드는 요청·응답 로그에서 가린다(app.module.ts redact).
 */
@ApiExcludeController()
@Controller('sso/phone-login')
export class SsoPhoneLoginController {
  constructor(
    @InjectRepository(OauthClient)
    private readonly clients: Repository<OauthClient>,
    private readonly authService: AuthService,
    private readonly smsAuth: SmsAuthService,
  ) {}

  /** `{ loginPhone, clientIp }` → `{ challengeId, binding, expiresIn, retryAfter }` */
  @Post('request')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async request(@Headers('authorization') authorization: string | undefined, @Body() body: Payload) {
    const client = await this.authenticate(authorization);
    return this.smsAuth.requestCode(body?.loginPhone, this.clientIp(body), client);
  }

  /**
   * `{ loginPhone, code, challengeId, binding, clientIp }`
   * → 회원이면 `{ sub, ...동의 범위의 프로필 }`, 번호를 쓰는 계정이 없으면 `{ sub: null, signupTicket }`.
   */
  @Post('verify')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async verify(@Headers('authorization') authorization: string | undefined, @Body() body: Payload) {
    const client = await this.authenticate(authorization);
    const phone = await this.smsAuth.verifyCode(body ?? {}, body?.binding, this.clientIp(body), client);
    return (await this.authService.loginWithVerifiedPhone(client, phone)) ??
      { sub: null, signupTicket: await this.smsAuth.issueSignupTicket(client, phone) };
  }

  /**
   * `{ signupTicket, name, birthDate?, email? }` → `{ sub, ...동의 범위의 프로필 }`
   *
   * 🔴 `email` 은 받기만 하고 저장하지 않는다. 확인되지 않은 값인데 `users.email` 은 신원 근거로 쓰인다 —
   *    id_token 의 email(기성 OIDC 클라이언트의 사용자 식별), 관리자·API 권한을 이메일로 지정하는 화면,
   *    소셜·이메일 가입의 중복 거절. 남의 주소를 적으면 그 사람 행세를 하거나 가입을 막을 수 있다.
   */
  @Post('signup')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async signup(@Headers('authorization') authorization: string | undefined, @Body() body: Payload) {
    const client = await this.authenticate(authorization);
    const profile = signupProfile(body);
    const phone = await this.smsAuth.consumeSignupTicket(client, body?.signupTicket);
    return this.authService.signupWithVerifiedPhone(client, phone, profile);
  }

  private async authenticate(authorization: string | undefined) {
    const client = await authenticateServiceClient(this.clients, authorization);
    this.authService.assertAutoGrant(client);
    return client;
  }

  /** 횟수 제한에 쓰는 실제 접속자 주소. 요청 자체의 IP 는 서비스 서버라 쓸 수 없다. */
  private clientIp(body: Payload) {
    const ip = body?.clientIp;
    if (typeof ip !== 'string' || !isIP(ip)) throw new BadRequestException('접속자 IP(clientIp)가 필요합니다.');
    return ip;
  }
}
