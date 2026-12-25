import 'reflect-metadata';
import { DataSource } from 'typeorm';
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
import 'dotenv/config';

export const AppDataSource = new DataSource({
  type: 'postgres',
  host: process.env.API_DB_HOST || 'localhost',
  port: parseInt(process.env.API_DB_PORT || '5432', 10),
  username: process.env.API_DB_USER || 'pds_user',
  password: process.env.API_DB_PASSWORD || 'pds_password',
  database: process.env.API_DB_NAME || 'pds_api',
  synchronize: false,
  logging: true,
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
  migrations: ['src/migrations/*.ts'],
  migrationsTransactionMode: 'each',
  subscribers: [],
});
