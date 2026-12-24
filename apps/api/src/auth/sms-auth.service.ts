import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AligoProvider } from '../alimtalk/aligo.provider.js';
import { parseKoreanMobile } from '../common/utils/phone.util.js';
import { hourlyLimit, OneTimeCodes, otpSecret } from './one-time-code.js';

/** 코드를 요청한 연동 서비스. 없으면 플랫폼 웹 로그인이다. */
type SmsClient = { clientId: string; clientName: string };

const SIGNUP_TICKET_TTL = 10 * 60;
// 단문(SMS) 한도 90바이트(EUC-KR)에서 고정 문구 67바이트를 뺀 만큼만 이름을 싣는다
const SENDER_NAME_BYTES = 23;

function senderName(name: string) {
  let bytes = 0;
  let result = '';
  for (const char of name.trim()) {
    bytes += char.codePointAt(0)! > 127 ? 2 : 1;
    if (bytes > SENDER_NAME_BYTES) break;
    result += char;
  }
  return result;
}

// 용도를 서비스마다 갈라 다른 서비스나 웹 로그인의 코드가 통하지 않게 한다
const purposeOf = (client?: SmsClient) => (client ? `sso:${client.clientId}` : 'login');

/**
 * 국내 휴대폰 문자 로그인. 코드 처리는 이메일 로그인과 같은 `OneTimeCodes` 다.
 * 회원은 코드가 맞은 뒤에만 찾는다(`AuthService` 의 번호 판정) — 발송 응답은 가입 여부와 무관하다.
 */
@Injectable()
export class SmsAuthService {
  private readonly codes: OneTimeCodes;

  constructor(
    @Inject('REDIS_CLIENT') redis: Redis,
    private readonly aligo: AligoProvider,
  ) {
    this.codes = new OneTimeCodes(redis, {
      kind: 'sms',
      isConfigured: () => this.isConfigured(),
      // 문자는 건당 요금이 들고 남의 번호로 쏟아질 수 있어 메일보다 좁게 잡는다
      limits: () => ({
        perIp: 20, perTarget: 5, dailyPerTarget: 10,
        global: hourlyLimit(process.env.API_SMS_OTP_HOURLY_LIMIT, 100),
      }),
      unavailable: '문자 인증을 잠시 사용할 수 없습니다. 다른 로그인 수단을 이용해주세요.',
      deliveryFailed: '인증 문자를 보내지 못했습니다. 잠시 후 다시 시도해주세요.',
    });
  }

  isConfigured() {
    return Boolean(
      process.env.API_ALIGO_API_KEY?.trim() &&
      process.env.API_ALIGO_USER_ID?.trim() &&
      otpSecret().length >= 32,
    );
  }

  private phone(value: unknown) {
    const phone = typeof value === 'string' && value.length <= 32 ? parseKoreanMobile(value) : null;
    if (!phone) {
      throw new BadRequestException(
        '국내 휴대폰 번호만 사용할 수 있습니다. 해외 번호는 소셜 계정이나 이메일로 로그인해주세요.',
      );
    }
    return phone;
  }

  /** `userId` 를 주면 로그인한 회원의 번호 변경용 코드다. 로그인 코드와 서로 통하지 않는다. */
  async requestCode(value: unknown, ip: string, client?: SmsClient, userId?: string) {
    const phone = this.phone(value);
    return this.codes.issue({
      target: phone, ip, purpose: userId ? 'link' : purposeOf(client), userId,
      deliver: async (code) => {
        // 단문(SMS) 한도 90바이트(EUC-KR) 안이어야 한다
        await this.aligo.sendSms({
          receiverPhone: phone, type: 'SMS',
          message: `[${senderName(client?.clientName ?? '파란대나무숲')}] ${userId ? '번호 변경' : '로그인'} 인증번호 ${code}\n5분 안에 입력하고 남에게 알려주지 마세요.`,
        });
      },
    });
  }

  async verifyCode(
    input: { loginPhone?: unknown; code?: unknown; challengeId?: unknown }, binding: unknown, ip: string,
    client?: SmsClient, userId?: string,
  ) {
    const phone = this.phone(input.loginPhone);
    await this.codes.consume(input, binding, { target: phone, ip, purpose: userId ? 'link' : purposeOf(client), userId });
    return phone;
  }

  /** 확인을 마친 번호로 가입할 수 있는 표(10분·1회용). 이 서비스·이 번호에 묶인다. */
  issueSignupTicket(client: SmsClient, phone: string) {
    return this.codes.issueTicket(client.clientId, phone, SIGNUP_TICKET_TTL);
  }

  /** 가입표를 써 버리고 확인된 번호를 돌려준다. */
  async consumeSignupTicket(client: SmsClient, ticket: unknown) {
    const phone = await this.codes.consumeTicket(client.clientId, ticket);
    if (!phone) {
      throw new BadRequestException('가입 확인이 만료되었습니다. 휴대폰 번호를 다시 인증해주세요.');
    }
    return phone;
  }
}
