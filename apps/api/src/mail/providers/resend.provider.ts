import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  MailProvider,
  MailProviderEvent,
  MailProviderMessage,
  MailSendInput,
  MailSendResult,
  MailStatus,
} from './mail-provider.js';

const API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 10_000;
const WEBHOOK_TOLERANCE_SEC = 300;

/** Resend 이벤트 이름(웹훅은 `email.` 접두사, 조회의 `last_event` 는 접두사 없음) → 플랫폼 상태 */
const STATUS_BY_EVENT: Record<string, MailStatus> = {
  sent: 'accepted',
  delivered: 'delivered',
  delivery_delayed: 'delayed',
  bounced: 'bounced',
  complained: 'complained',
  failed: 'failed',
};

function header(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

function messageId(value: unknown): string | null {
  return typeof value === 'string' &&
    value.trim() &&
    value.length <= 998 &&
    !/[\r\n]/.test(value)
    ? value.trim()
    : null;
}

@Injectable()
export class ResendMailProvider implements MailProvider {
  readonly name = 'resend';

  private apiKey(): string {
    return (
      process.env.API_RESEND_API_KEY ||
      process.env.RESEND_API_KEY ||
      ''
    ).trim();
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey());
  }

  async send(input: MailSendInput): Promise<MailSendResult> {
    let response: Response;
    try {
      // Native fetch avoids the app's axios interceptor, which logs request bodies.
      response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey()}`,
          'Content-Type': 'application/json',
          ...(input.idempotencyKey && {
            'Idempotency-Key': input.idempotencyKey,
          }),
        },
        body: JSON.stringify({
          from: input.from,
          to: input.to,
          ...(input.cc?.length && { cc: input.cc }),
          ...(input.bcc?.length && { bcc: input.bcc }),
          ...(input.replyTo?.length && { reply_to: input.replyTo }),
          subject: input.subject,
          ...(input.text !== undefined && { text: input.text }),
          ...(input.html !== undefined && { html: input.html }),
          ...(input.headers && { headers: input.headers }),
          ...(input.attachments?.length && {
            attachments: input.attachments.map((file) => ({
              filename: file.filename,
              content: file.content,
              ...(file.contentType && { content_type: file.contentType }),
              ...(file.contentId && { content_id: file.contentId }),
            })),
          }),
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (error: any) {
      return {
        ok: false,
        uncertain: true,
        error: `발송처에 닿지 못했습니다: ${error?.message || error}`.slice(0, 500),
      };
    }
    const payload = (await response.json().catch(() => null)) as {
      id?: string;
      message?: string;
    } | null;
    if (response.ok && payload?.id) return { ok: true, providerId: payload.id };
    return {
      ok: false,
      // 5xx·429·408 은 나갔는지 알 수 없다. 409 는 같은 키의 요청이 진행 중이라는 뜻이다.
      uncertain:
        response.ok ||
        response.status >= 500 ||
        [408, 409, 429].includes(response.status),
      error: (payload?.message || `발송 응답 오류 (${response.status})`).slice(
        0,
        500,
      ),
    };
  }

  async fetch(providerId: string): Promise<MailProviderMessage | null> {
    const response = await fetch(`${API_URL}/${encodeURIComponent(providerId)}`, {
      headers: { Authorization: `Bearer ${this.apiKey()}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 404 || response.status === 422) return null;
    if (!response.ok) throw new Error(`발송처 조회 오류 (${response.status})`);
    const data = (await response.json()) as Record<string, any>;
    if (data.id !== providerId) return null;
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
    const createdAt = new Date(data.created_at);
    return {
      providerId,
      messageId: messageId(data.message_id),
      status: STATUS_BY_EVENT[data.last_event] ?? null,
      from: typeof data.from === 'string' ? data.from : '',
      to: list(data.to),
      cc: list(data.cc),
      subject: typeof data.subject === 'string' ? data.subject : '',
      text: typeof data.text === 'string' ? data.text : null,
      html: typeof data.html === 'string' ? data.html : null,
      createdAt: Number.isNaN(createdAt.getTime()) ? null : createdAt,
    };
  }

  /**
   * Resend 웹훅은 Svix 서명이다: `${svix-id}.${svix-timestamp}.${body}` 를
   * `whsec_` 뒤 base64 키로 HMAC-SHA256 한 값이 `v1,<base64>` 로 온다(여러 개면 공백 구분).
   */
  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): MailProviderEvent | null {
    const secret = (process.env.API_RESEND_WEBHOOK_SECRET || '').trim();
    if (!secret) throw new Error('Webhook secret is not configured');
    const id = header(headers['svix-id']);
    const timestamp = header(headers['svix-timestamp']);
    const signatures = header(headers['svix-signature']);
    const seconds = Number(timestamp);
    if (
      !id ||
      !signatures ||
      !Number.isFinite(seconds) ||
      Math.abs(Date.now() / 1000 - seconds) > WEBHOOK_TOLERANCE_SEC
    ) {
      throw new Error('Invalid webhook signature');
    }
    const expected = createHmac(
      'sha256',
      Buffer.from(secret.replace(/^whsec_/, ''), 'base64'),
    )
      .update(`${id}.${timestamp}.`)
      .update(rawBody)
      .digest();
    const valid = signatures.split(' ').some((entry) => {
      const [version, value] = entry.split(',');
      if (version !== 'v1' || !value) return false;
      const got = Buffer.from(value, 'base64');
      return got.length === expected.length && timingSafeEqual(got, expected);
    });
    if (!valid) throw new Error('Invalid webhook signature');

    const event = JSON.parse(rawBody.toString('utf8')) as {
      type?: string;
      created_at?: string;
      data?: { email_id?: string; message_id?: string };
    };
    const status = STATUS_BY_EVENT[String(event.type).replace(/^email\./, '')];
    const occurredAt = new Date(event.created_at ?? '');
    if (!status || !event.data?.email_id || Number.isNaN(occurredAt.getTime())) {
      return null;
    }
    return {
      eventId: id,
      providerId: event.data.email_id,
      status,
      occurredAt,
      messageId: messageId(event.data.message_id),
    };
  }
}
