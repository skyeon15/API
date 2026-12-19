import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommonModule } from '../common/common.module.js';
import { UserModule } from '../users/user.module.js';
import { MailMessage } from './entities/mail-message.entity.js';
import { MailProviderModule } from './mail-provider.module.js';
import { MailWebhookController } from './mail-webhook.controller.js';
import { MailController } from './mail.controller.js';
import { MailService } from './mail.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([MailMessage]),
    CommonModule,
    MailProviderModule,
    // 서비스 콜백(ServiceWebhookService)을 빌려 쓴다
    forwardRef(() => UserModule),
  ],
  controllers: [MailController, MailWebhookController],
  providers: [MailService],
  exports: [MailService],
})
export class MailModule {}
