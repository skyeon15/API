import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { EmailAuthController } from './email-auth.controller.js';
import { EmailAuthService } from './email-auth.service.js';
import { SmsAuthController } from './sms-auth.controller.js';
import { SmsAuthService } from './sms-auth.service.js';
import { AligoProvider } from '../alimtalk/aligo.provider.js';
import { SsoAdminController } from './sso-admin.controller.js';
import { SsoMembersController } from './sso-members.controller.js';
import { SsoSocialLoginController } from './sso-social-login.controller.js';
import { SsoPhoneLoginController } from './sso-phone-login.controller.js';
import { SocialTokenService } from './social-token.service.js';
import { IdTokenKeyService } from './id-token-key.service.js';
import { OidcDiscoveryController } from './oidc-discovery.controller.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { MailProviderModule } from '../mail/mail-provider.module.js';
import { LegalModule } from '../legal/legal.module.js';
import { User } from '../users/entities/user.entity.js';
import { ApiServiceGrant } from '../admin/entities/api-service-grant.entity.js';
import { ApiGrantsController } from '../admin/api-grants.controller.js';
import { RefreshToken } from './entities/refresh-token.entity.js';
import { UserSocialAccount } from './entities/user-social-account.entity.js';
import { OauthClient } from './entities/oauth-client.entity.js';
import { OauthGrant } from './entities/oauth-grant.entity.js';
import { OauthClientAdmin } from './entities/oauth-client-admin.entity.js';
import { jwtSecret } from '../common/utils/jwt-secret.util.js';
import { OauthClientAccess } from './entities/oauth-client-access.entity.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      User,
      RefreshToken,
      UserSocialAccount,
      OauthClient,
      OauthGrant,
      OauthClientAdmin,
      OauthClientAccess,
      ApiServiceGrant, // 회원별 API 이용 권한 관리(api-grants)
    ]),
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: jwtSecret(),
        signOptions: { expiresIn: '15m' },
      }),
    }),
    MailProviderModule,
    forwardRef(() => LegalModule), // authorize 의 마케팅 수신 동의 관문
  ],
  providers: [
    AuthService,
    EmailAuthService,
    SmsAuthService,
    AligoProvider, // 상태·의존이 없어 AlimtalkModule 을 거치지 않고 바로 쓴다(문자 로그인)
    SocialTokenService,
    IdTokenKeyService,
    JwtAuthGuard,
  ],
  controllers: [
    AuthController,
    EmailAuthController,
    SmsAuthController,
    SsoAdminController,
    ApiGrantsController,
    SsoMembersController,
    SsoSocialLoginController,
    SsoPhoneLoginController,
    OidcDiscoveryController,
  ],
  exports: [AuthService, JwtModule, JwtAuthGuard],
})
export class AuthModule {}
