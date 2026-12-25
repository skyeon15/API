import { Logger, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { LoggingInterceptor } from './common/logging.interceptor.js';
import { truncateBody } from './common/log-utils.js';
import { ServeStaticModule } from '@nestjs/serve-static';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { WruaModule } from './wrua/wrua.module.js';
import { LostarkModule } from './lostark/lostark.module.js';
import { CommonModule } from './common/common.module.js';
import { RedisModule } from './common/redis/redis.module.js';
import { NeisModule } from './neis/neis.module.js';
import { InfoModule } from './info/info.module.js';
import { AlimtalkModule } from './alimtalk/alimtalk.module.js';
import { MailModule } from './mail/mail.module.js';
import { UserModule } from './users/user.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { HealthModule } from './health/health.module.js';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LoggerModule } from 'nestjs-pino';
import { ApiKey } from './admin/entities/api-key.entity.js';
import { ApiServiceGrant } from './admin/entities/api-service-grant.entity.js';
import { User } from './users/entities/user.entity.js';
import { PaymentMethod } from './users/entities/payment-method.entity.js';
import { PaymentMethodUsage } from './users/entities/payment-method-usage.entity.js';
import { ServiceCustomer } from './users/entities/service-customer.entity.js';
import { ServiceWebhook } from './users/entities/service-webhook.entity.js';
import { PayappSeller } from './users/entities/payapp-seller.entity.js';
import { PaymentTransaction } from './users/entities/payment-transaction.entity.js';
import { WithdrawnUserArchive } from './users/entities/withdrawn-user-archive.entity.js';
import { CashReceipt } from './users/entities/cash-receipt.entity.js';
import { VerificationCode } from './users/entities/verification-code.entity.js';
import { RefreshToken } from './auth/entities/refresh-token.entity.js';
import { UserSocialAccount } from './auth/entities/user-social-account.entity.js';
import { OauthClient } from './auth/entities/oauth-client.entity.js';
import { OauthGrant } from './auth/entities/oauth-grant.entity.js';
import { OauthClientAdmin } from './auth/entities/oauth-client-admin.entity.js';
import { OauthClientAccess } from './auth/entities/oauth-client-access.entity.js';
import { AuditLog } from './audit/entities/audit-log.entity.js';
import { AlimtalkChannel } from './alimtalk/entities/channel.entity.js';
import { AlimtalkTemplate } from './alimtalk/entities/template.entity.js';
import { AlimtalkMessage } from './alimtalk/entities/message.entity.js';
import { MailMessage } from './mail/entities/mail-message.entity.js';
import { LegalConsent } from './legal/entities/legal-consent.entity.js';
import { MarketingConsent } from './legal/entities/marketing-consent.entity.js';
import { LegalModule } from './legal/legal.module.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            singleLine: false, // 객체를 여러 줄로 보기 편하게 출력
            levelFirst: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname',
            messageFormat: '{req.method} {req.url} {res.statusCode} - {msg}',
          },
        },
        // 요청 및 응답에서 필요한 정보만 추출하고 안전하게 직렬화
        serializers: {
          req: (req) => {
            const raw = req.raw || req;
            return {
              id: req.id,
              method: req.method,
              url: req.url,
              query: JSON.parse(JSON.stringify(req.query || {})),
              body: truncateBody(JSON.parse(JSON.stringify(raw.body || {}))),
              remoteAddress:
                raw.headers?.['x-forwarded-for'] || raw.socket?.remoteAddress,
            };
          },
          res: (res) => {
            const raw = res.raw || res;
            return {
              statusCode: res.statusCode,
              body: truncateBody(raw._responseBody),
            };
          },
        },
        redact: {
          paths: [
            'req.body.password',
            'req.body.code',
            'req.body.loginPhone', // 문자 로그인 번호
            'req.body.challengeId',
            // 서비스 서버용 문자 로그인(/sso/phone-login). 응답 본문도 기록되므로 함께 가린다
            'req.body.binding',
            'req.body.signupTicket',
            'res.body.challengeId',
            'res.body.binding',
            'res.body.signupTicket',
            'res.body.phone_number',
            'req.body.token',
            'req.body.turnstileToken',
            'req.body.secret',
            'req.body.api_key',
            'req.body.apiKey',
            'req.body.apikey',
            'req.body.userid',
            // 페이앱 알림에 실려 오는 판매자 연동 비밀값(위조 판별에 쓴다)
            'req.body.linkkey',
            'req.body.linkval',
            'req.query.linkkey',
            'req.query.linkval',
            'req.headers.authorization',
          ],
          censor: '***',
        },
        autoLogging: {
          ignore: (req) => req.url === '/health',
        },
        // 성공/실패 메시지 커스텀
        customSuccessMessage: (req, res) => `Request completed`,
        customErrorMessage: (req, res, err) => `Request failed: ${err.message}`,
      },
    }),
    TypeOrmModule.forRootAsync({
      useFactory: () => {
        const logger = new Logger('Database');
        const host = process.env.API_DB_HOST || 'localhost';
        const port = parseInt(process.env.API_DB_PORT || '5432', 10);
        const database = process.env.API_DB_NAME || 'pds_api';
        const username = process.env.API_DB_USER || 'pds_user';

        logger.log(`데이터베이스 연결을 시도합니다...`);
        logger.log(
          `언결 설정: Host=${host}, Port=${port}, Database=${database}, User=${username}`,
        );

        return {
          type: 'postgres',
          host,
          port,
          username,
          password: process.env.API_DB_PASSWORD || 'pds_password',
          database,
          entities: [
            ApiKey,
            ApiServiceGrant,
            User,
            PaymentMethod,
            PaymentMethodUsage,
            ServiceCustomer,
            ServiceWebhook,
            PayappSeller,
            PaymentTransaction,
            CashReceipt,
            VerificationCode,
            RefreshToken,
            UserSocialAccount,
            OauthClient,
            OauthGrant,
            OauthClientAdmin,
            OauthClientAccess,
            AuditLog,
            AlimtalkChannel,
            AlimtalkTemplate,
            AlimtalkMessage,
            MailMessage,
            WithdrawnUserArchive,
            LegalConsent,
            MarketingConsent,
          ],
          synchronize: false,
          migrations: [join(__dirname, 'migrations/*.{ts,js}')],
          migrationsRun: true,
          migrationsTransactionMode: 'each',
          retryAttempts: 3,
          retryDelay: 3000,
          verboseRetryLog: true,
        };
      },
    }),
    UserModule,
    AuditModule,
    WruaModule,
    LostarkModule,
    CommonModule,
    RedisModule,
    NeisModule,
    InfoModule,
    AlimtalkModule,
    MailModule,
    LegalModule,
    AuthModule,
    HealthModule,
    ServeStaticModule.forRoot({
      rootPath: join(process.cwd(), 'public'),
      serveRoot: '/public',
    }),
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {}
