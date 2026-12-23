import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { EmailAuthController } from './email-auth.controller.js';
import { EmailAuthService } from './email-auth.service.js';
import { SsoAdminController } from './sso-admin.controller.js';
import { SsoMembersController } from './sso-members.controller.js';
import { SsoSocialLoginController } from './sso-social-login.controller.js';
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
        secret: process.env.API_JWT_SECRET || 'pds-jwt-secret',
        signOptions: { expiresIn: '15m' },
      }),
    }),
    MailProviderModule,
    forwardRef(() => LegalModule), // authorize 의 마케팅 수신 동의 관문
  ],
  providers: [
    AuthService,
    EmailAuthService,
    SocialTokenService,
    IdTokenKeyService,
    JwtAuthGuard,
  ],
  controllers: [
    AuthController,
    EmailAuthController,
    SsoAdminController,
    ApiGrantsController,
    SsoMembersController,
    SsoSocialLoginController,
    OidcDiscoveryController,
  ],
  exports: [AuthService, JwtModule, JwtAuthGuard],
})
export class AuthModule {}
