/**
 * 메일 발송처(현재 Resend)를 갈아끼우는 경계.
 *
 * 🔴 이 파일 밖으로 발송처 고유 형식(요청 필드명·이벤트 이름·서명 헤더)을 내보내지 않는다.
 *    연동 서비스는 플랫폼의 `MailStatus` 와 플랫폼 메일 id 만 안다 — 발송처를 바꿀 때
 *    구현체 하나만 새로 쓰면 되게 하려는 것이다.
 */

export const MAIL_PROVIDER = 'MAIL_PROVIDER';

/** 플랫폼이 쓰는 발송 상태. `sending`·`uncertain` 은 발송처 응답을 받기 전 상태다 */
export const MAIL_STATUSES = [
  'sending',
  'uncertain',
  'accepted',
  'delivered',
  'delayed',
  'bounced',
  'complained',
  'failed',
] as const;
export type MailStatus = (typeof MAIL_STATUSES)[number];

export interface MailAttachment {
  filename: string;
  /** base64 */
  content: string;
  contentType?: string;
  /** 본문 속 `cid:` 이미지 */
  contentId?: string;
}

export interface MailSendInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: MailAttachment[];
  /** 같은 키로 다시 보내면 발송처가 한 통만 내보낸다 */
  idempotencyKey?: string;
}

export type MailSendResult =
  | { ok: true; providerId: string }
  /** `uncertain` 이면 나갔는지 모른다 — 같은 키로 재시도해야 안전하다 */
  | { ok: false; uncertain: boolean; error: string };

/** 발송처에 남아 있는 발송 건 */
export interface MailProviderMessage {
  providerId: string;
  /** RFC 5322 Message-ID 헤더 */
  messageId: string | null;
  status: MailStatus | null;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  createdAt: Date | null;
}

export interface MailProviderEvent {
  eventId: string;
  providerId: string;
  status: MailStatus;
  occurredAt: Date;
  messageId: string | null;
}

export interface MailProvider {
  readonly name: string;
  isConfigured(): boolean;
  send(input: MailSendInput): Promise<MailSendResult>;
  /** 없으면 null. 조회 자체가 실패하면 던진다 */
  fetch(providerId: string): Promise<MailProviderMessage | null>;
  /**
   * 발송처 웹훅을 검증하고 해석한다. 서명이 틀리면 던지고,
   * 우리가 다루지 않는 이벤트면 null 을 돌려준다.
   */
  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): MailProviderEvent | null;
}
