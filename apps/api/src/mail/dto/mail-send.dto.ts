import { ApiProperty } from '@nestjs/swagger';

export class MailAttachmentDto {
  @ApiProperty({ description: '파일 이름', example: 'proposal.pdf' })
  filename: string;

  @ApiProperty({ description: '파일 내용(base64)' })
  content: string;

  @ApiProperty({ description: 'MIME 형식', required: false, example: 'application/pdf' })
  contentType?: string;

  @ApiProperty({
    description: '본문에서 `cid:<값>` 으로 가리킬 이미지 id',
    required: false,
    example: 'logo',
  })
  contentId?: string;
}

/** 메일 발송 요청 DTO */
export class MailSendDto {
  @ApiProperty({
    description: '발신 주소. 발송처에 인증된 도메인이어야 해요.',
    example: '파란대나무숲 <no-reply@bbforest.net>',
  })
  from: string;

  @ApiProperty({
    description: '수신 주소(하나 또는 여러 개). to·cc·bcc 합쳐 50개까지',
    example: ['user@example.com'],
  })
  to: string | string[];

  @ApiProperty({ description: '참조', required: false, type: [String] })
  cc?: string | string[];

  @ApiProperty({ description: '숨은 참조', required: false, type: [String] })
  bcc?: string | string[];

  @ApiProperty({ description: '회신 주소', required: false, type: [String] })
  replyTo?: string | string[];

  @ApiProperty({ description: '제목', example: '[파란대나무숲] 주문이 접수됐어요' })
  subject: string;

  @ApiProperty({ description: '텍스트 본문. text·html 중 하나는 필요해요.', required: false })
  text?: string;

  @ApiProperty({ description: 'HTML 본문', required: false })
  html?: string;

  @ApiProperty({
    description: '추가 메일 헤더(답장 스레드용 In-Reply-To·References 등)',
    required: false,
    example: { 'In-Reply-To': '<abc@example.com>' },
  })
  headers?: Record<string, string>;

  @ApiProperty({ description: '첨부 파일', required: false, type: [MailAttachmentDto] })
  attachments?: MailAttachmentDto[];

  @ApiProperty({
    description:
      '중복 발송 방지 키. 같은 키로 다시 요청하면 새로 보내지 않고 처음 결과를 돌려줘요.',
    required: false,
    example: 'order-paid-20261219-0001',
  })
  idempotencyKey?: string;

  @ApiProperty({
    description: 'false 면 본문을 기록에 남기지 않아요(인증코드 등).',
    required: false,
    default: true,
  })
  storeContent?: boolean;
}

export class MailWebhookDto {
  @ApiProperty({ description: '전달 상태를 받을 주소(https)', example: 'https://example.com/api/webhooks/mail' })
  url: string;

  @ApiProperty({
    description: '받을 이벤트',
    example: ['mail.delivered', 'mail.bounced', 'mail.failed'],
    type: [String],
  })
  events: string[];
}
