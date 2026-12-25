import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { LegalConsent } from './entities/legal-consent.entity.js';
import { MarketingConsent } from './entities/marketing-consent.entity.js';
import { LegalController } from './legal.controller.js';
import { SsoMarketingController } from './sso-marketing.controller.js';
import { OauthClient } from '../auth/entities/oauth-client.entity.js';
import { LegalDocumentsService } from './legal-documents.service.js';
import { LegalConsentsService } from './legal-consents.service.js';

@Module({
  // AuthModule 은 세션 쿠키를 읽을 JwtModule 을 내보낸다. AuthModule 도 로그인 관문(authorize)에서
  // 동의 여부를 물으려고 이 모듈을 가져가므로 양쪽 다 forwardRef 다.
  imports: [
    TypeOrmModule.forFeature([LegalConsent, MarketingConsent, OauthClient]),
    forwardRef(() => AuthModule),
  ],
  controllers: [LegalController, SsoMarketingController],
  providers: [LegalDocumentsService, LegalConsentsService],
  exports: [LegalDocumentsService, LegalConsentsService],
})
export class LegalModule {}
