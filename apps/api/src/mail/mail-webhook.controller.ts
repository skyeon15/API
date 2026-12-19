import {
  BadRequestException,
  Controller,
  HttpCode,
  Post,
  Req,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { MailService } from './mail.service.js';

/** 발송처가 전달 상태를 알려 오는 곳. 발송처를 바꾸면 그쪽 대시보드에 이 주소를 등록한다 */
@ApiExcludeController()
@Controller('webhooks/mail')
export class MailWebhookController {
  constructor(private readonly mail: MailService) {}

  @Post()
  @HttpCode(200)
  handle(@Req() req: RawBodyRequest<any>) {
    // 서명검증에는 가공되지 않은 원본 바디(rawBody)가 필요 (main.ts에서 rawBody:true 설정)
    if (!req.rawBody) {
      throw new BadRequestException('원본 요청 바디를 읽을 수 없습니다.');
    }
    return this.mail.handleProviderWebhook(req.rawBody, req.headers);
  }
}
