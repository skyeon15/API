import { Module } from '@nestjs/common';
import { MAIL_PROVIDER } from './providers/mail-provider.js';
import { ResendMailProvider } from './providers/resend.provider.js';

/**
 * 발송처 구현체를 고르는 한 곳. 발송처를 바꾸려면 `useClass` 만 바꾼다.
 *
 * `MailModule` 과 따로 둔 이유: 인증 모듈(이메일 코드)도 발송처가 필요한데,
 * `MailModule` 은 `UserModule` 에 기대고 `UserModule` 은 다시 인증 모듈에 기댄다.
 * 의존이 없는 모듈로 떼어 그 고리 밖에 둔다.
 */
@Module({
  providers: [{ provide: MAIL_PROVIDER, useClass: ResendMailProvider }],
  exports: [MAIL_PROVIDER],
})
export class MailProviderModule {}
