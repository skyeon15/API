import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiKey } from '../admin/entities/api-key.entity.js';
import { CurrentApiKey } from '../common/decorators/api-key.decorator.js';
import { Service } from '../common/decorators/service.decorator.js';
import { ApiKeyGuard } from '../common/guards/api-key.guard.js';
import { MAIL_WEBHOOK_EVENTS } from '../users/entities/service-webhook.entity.js';
import { ServiceWebhookService } from '../users/service-webhook.service.js';
import { MailSendDto, MailWebhookDto } from './dto/mail-send.dto.js';
import { MailService } from './mail.service.js';

/**
 * 연동 서비스의 메일 발송 창구.
 *
 * 🔴 자격은 **API 키뿐**이다(`ApiKeyGuard`). 세션을 함께 받는 `ApiKeyOrSessionGuard` 는
 *    로그인만 하면 서비스 권한 검사 없이 통과하므로, 여기 쓰면 아무 회원이나
 *    우리 도메인으로 메일을 보낼 수 있게 된다.
 */
@ApiTags('메일')
@ApiBearerAuth('api-key')
@UseGuards(ApiKeyGuard)
@Service('mail')
@Controller('mail')
export class MailController {
  constructor(
    private readonly mail: MailService,
    private readonly webhooks: ServiceWebhookService,
  ) {}

  /** 발송 기록·콜백은 서비스(=키 소유자) 단위로 갈린다 */
  private owner(apiKey: ApiKey): string {
    if (!apiKey?.userId) {
      throw new ForbiddenException('소유자가 지정된 API 키가 필요해요.');
    }
    return apiKey.userId;
  }

  @Post('send')
  @ApiOperation({
    summary: '메일 발송',
    description:
      '메일 한 통을 보내요. 201 은 접수, 400·422 는 발송되지 않음, 502·503 은 발송 여부를 ' +
      '알 수 없다는 뜻이에요. 502·503 이면 같은 `idempotencyKey`(또는 `Idempotency-Key` 헤더)로 ' +
      '다시 요청하세요.',
  })
  @ApiResponse({ status: 201, description: '발송처가 메일을 접수했어요.' })
  send(
    @Body() body: MailSendDto,
    @CurrentApiKey() apiKey: ApiKey,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    // 키는 본문 대신 `Idempotency-Key` 헤더로 줘도 된다.
    return this.mail.send(
      this.owner(apiKey),
      idempotencyKey && body && !body.idempotencyKey
        ? { ...body, idempotencyKey }
        : body,
    );
  }

  @Get('messages/:id')
  @ApiOperation({
    summary: '발송 건 조회',
    description: '발송 상태와 보낸 그대로의 제목·본문을 돌려줘요.',
  })
  @ApiParam({ name: 'id', description: '발송 응답으로 받은 메일 id' })
  get(@Param('id') id: string, @CurrentApiKey() apiKey: ApiKey) {
    return this.mail.get(this.owner(apiKey), id);
  }

  @Get('webhooks')
  @ApiOperation({ summary: '등록한 전달 상태 콜백 목록' })
  listWebhooks(@CurrentApiKey() apiKey: ApiKey) {
    return this.webhooks.list(this.owner(apiKey));
  }

  @Post('webhooks')
  @ApiOperation({
    summary: '전달 상태 콜백 등록',
    description:
      '메일 전달 상태가 바뀔 때 알림을 받을 주소를 등록해요. 시크릿은 이때 한 번만 보여줘요. ' +
      '`X-PDS-Signature: t=<초>,v1=<hex>` 서명은 `${t}.${본문}` 의 HMAC-SHA256 이에요.',
  })
  createWebhook(@Body() body: MailWebhookDto, @CurrentApiKey() apiKey: ApiKey) {
    if (!body?.events?.length) {
      throw new BadRequestException(
        `events 에 ${MAIL_WEBHOOK_EVENTS.join(', ')} 중 받을 것을 적어주세요.`,
      );
    }
    return this.webhooks.create(this.owner(apiKey), body, MAIL_WEBHOOK_EVENTS);
  }

  @Delete('webhooks/:id')
  @ApiOperation({ summary: '전달 상태 콜백 삭제' })
  removeWebhook(@Param('id') id: string, @CurrentApiKey() apiKey: ApiKey) {
    return this.webhooks.remove(this.owner(apiKey), id);
  }
}
