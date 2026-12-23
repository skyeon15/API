import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AligoProvider } from '../alimtalk/aligo.provider.js';
import { parseKoreanMobile } from '../common/utils/phone.util.js';
import { hourlyLimit, OneTimeCodes, otpSecret } from './one-time-code.js';

/**
 * 국내 휴대폰 문자 로그인. 코드 처리는 이메일 로그인과 같은 `OneTimeCodes` 다.
 * 회원은 코드가 맞은 뒤에만 찾는다(`AuthService.createPhoneSession`) — 발송 응답은 가입 여부와 무관하다.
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

  async requestCode(value: unknown, ip: string) {
    const phone = this.phone(value);
    return this.codes.issue({
      target: phone, ip, purpose: 'login',
      deliver: async (code) => {
        // 단문(SMS) 한도 90바이트(EUC-KR) 안이어야 한다
        await this.aligo.sendSms({
          receiverPhone: phone, type: 'SMS',
          message: `[파란대나무숲] 로그인 인증번호 ${code}\n5분 안에 입력하고 남에게 알려주지 마세요.`,
        });
      },
    });
  }

  async verifyCode(
    input: { loginPhone?: unknown; code?: unknown; challengeId?: unknown }, binding: unknown, ip: string,
  ) {
    const phone = this.phone(input.loginPhone);
    await this.codes.consume(input, binding, { target: phone, ip, purpose: 'login' });
    return phone;
  }
}
