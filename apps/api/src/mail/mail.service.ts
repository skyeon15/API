import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { ServiceWebhookService } from '../users/service-webhook.service.js';
import { MailMessage } from './entities/mail-message.entity.js';
import {
  MAIL_PROVIDER,
  type MailProvider,
  type MailProviderEvent,
  type MailStatus,
} from './providers/mail-provider.js';

const MAX_RECIPIENTS = 50;
/** 발송처에 상태를 다시 묻는 최소 간격 */
const PROVIDER_CHECK_INTERVAL_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// 줄바꿈이 섞인 값은 헤더 주입이 된다.
const line = (max: number) =>
  z.string().trim().min(1).max(max).refine((v) => !/[\r\n]/.test(v));
// `이름 <주소>` 꼴도 받는다. 주소 자체의 최종 검증은 발송처가 한다.
const address = line(320).refine((v) => /^[^<>]*<[^<>\s@]+@[^<>\s@]+>$|^[^<>\s@]+@[^<>\s@]+$/.test(v));
const addresses = z
  .union([address, z.array(address)])
  .transform((v) => (Array.isArray(v) ? v : [v]));

const sendSchema = z
  .object({
    from: address,
    to: addresses,
    cc: addresses.optional(),
    bcc: addresses.optional(),
    replyTo: addresses.optional(),
    subject: line(998),
    text: z.string().optional(),
    html: z.string().optional(),
    headers: z.record(line(200), line(2000)).optional(),
    attachments: z
      .array(
        z.object({
          filename: line(255),
          content: z.string().min(1),
          contentType: line(255).optional(),
          contentId: line(255).optional(),
        }),
      )
      .max(20)
      .optional(),
    idempotencyKey: line(200).optional(),
    storeContent: z.boolean().optional(),
  })
  .refine((v) => v.text !== undefined || v.html !== undefined)
  .refine(
    (v) =>
      v.to.length >= 1 &&
      v.to.length + (v.cc?.length ?? 0) + (v.bcc?.length ?? 0) <= MAX_RECIPIENTS,
  );

/** 뒤 상태가 앞 상태를 덮지 못하게 한다(늦게 온 «접수»가 «도착»을 되돌리지 않는다) */
function regresses(current: MailStatus, next: MailStatus): boolean {
  return (
    ['delivered', 'bounced', 'complained'].includes(current) &&
    ['accepted', 'delayed'].includes(next)
  );
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);

  constructor(
    @InjectRepository(MailMessage)
    private readonly messages: Repository<MailMessage>,
    @Inject(MAIL_PROVIDER) private readonly provider: MailProvider,
    private readonly webhooks: ServiceWebhookService,
  ) {}

  /**
   * 메일 한 통을 보낸다.
   *
   * 응답 코드가 곧 «나갔는가»의 판정이다 — 호출 쪽은 이것만 보고 재시도를 정한다.
   * - 201: 발송처가 접수했다
   * - 400·422: 나가지 않았다(입력 오류 / 발송처가 거절)
   * - 502·503: 나갔는지 모른다. **같은 `idempotencyKey` 로** 다시 부르면 한 통만 나간다
   */
  async send(ownerUserId: string, body: unknown) {
    const parsed = sendSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(
        `메일 요청이 올바르지 않습니다: ${parsed.error.issues
          .map((issue) => issue.path.join('.') || '본문')
          .join(', ')}`,
      );
    }
    const input = parsed.data;
    if (!this.provider.isConfigured()) {
      throw new ServiceUnavailableException('메일 발송이 설정되지 않았습니다.');
    }

    let row = input.idempotencyKey
      ? await this.messages.findOneBy({
          ownerUserId,
          idempotencyKey: input.idempotencyKey,
        })
      : null;
    // 이미 접수된 키는 다시 보내지 않고 처음 결과를 돌려준다.
    if (row?.providerId) return { ...this.view(row), duplicated: true };
    if (!row) {
      try {
        row = await this.messages.save(
          this.messages.create({
            ownerUserId,
            provider: this.provider.name,
            idempotencyKey: input.idempotencyKey ?? null,
            status: 'sending',
            fromAddress: input.from,
            toAddresses: input.to,
            ccAddresses: input.cc ?? [],
            bccAddresses: input.bcc ?? [],
            replyTo: input.replyTo ?? [],
            subject: input.subject,
            text: input.storeContent === false ? null : (input.text ?? null),
            html: input.storeContent === false ? null : (input.html ?? null),
            attachments: input.attachments?.length
              ? input.attachments.map((file) => ({
                  filename: file.filename,
                  size: Math.floor((file.content.length * 3) / 4),
                  ...(file.contentId && { contentId: file.contentId }),
                }))
              : null,
          }),
        );
      } catch (error: any) {
        // 같은 키의 요청이 동시에 들어왔다. 먼저 들어온 쪽이 발송을 맡는다.
        if (error?.code !== '23505') throw error;
        row = await this.messages.findOneByOrFail({
          ownerUserId,
          idempotencyKey: input.idempotencyKey!,
        });
        if (row.providerId) return { ...this.view(row), duplicated: true };
      }
    }

    const result = await this.provider.send({
      ...input,
      // 서비스끼리 키가 겹치지 않게 소유자를 붙인다. 키가 없으면 기록 id 가 키다.
      idempotencyKey: input.idempotencyKey
        ? `${ownerUserId}/${input.idempotencyKey}`
        : `mail/${row.id}`,
    });

    if (!result.ok) {
      const status: MailStatus = result.uncertain ? 'uncertain' : 'failed';
      await this.messages
        .update(row.id, { status, error: result.error })
        .catch((error) => this.logger.error(`[Mail] 실패 기록 저장 실패: ${error?.message}`));
      const payload = { message: result.error, id: row.id, status };
      throw result.uncertain
        ? new BadGatewayException(payload)
        : new UnprocessableEntityException(payload);
    }

    // 🔴 발송처가 접수한 뒤의 저장 실패는 5xx 가 아니다 — 5xx 를 주면 호출 쪽이
    //    이미 나간 메일을 다시 보낸다(알림톡 2026-08-20 장애와 같은 길).
    row.status = 'accepted';
    row.providerId = result.providerId;
    row.sentAt = new Date();
    row.error = null;
    await this.messages
      .update(row.id, {
        status: row.status,
        providerId: row.providerId,
        sentAt: row.sentAt,
        error: null,
      })
      .catch((error) => this.logger.error(`[Mail] 발송 기록 저장 실패: ${error?.message}`));
    return this.view(row);
  }

  /** 발송 건 조회. 상태가 아직 확정되지 않았으면 발송처에 한 번 물어 갱신한다 */
  async get(ownerUserId: string, id: string) {
    if (!UUID.test(id)) throw new NotFoundException('메일을 찾을 수 없습니다.');
    const row = await this.messages.findOneBy({ id, ownerUserId });
    if (!row) return this.legacy(id);

    const settled = ['delivered', 'bounced', 'complained', 'failed'].includes(row.status);
    const checkedRecently =
      row.providerCheckedAt &&
      row.providerCheckedAt.getTime() > Date.now() - PROVIDER_CHECK_INTERVAL_MS;
    if (row.providerId && (!row.messageId || !settled) && !checkedRecently) {
      try {
        const remote = await this.provider.fetch(row.providerId);
        row.providerCheckedAt = new Date();
        if (remote?.messageId && !row.messageId) row.messageId = remote.messageId;
        // 웹훅이 더 정확하다. 웹훅을 한 번도 못 받은 건만 조회 결과로 채운다.
        if (remote?.status && !row.lastEventAt && !regresses(row.status, remote.status)) {
          row.status = remote.status;
        }
        await this.messages.update(row.id, {
          providerCheckedAt: row.providerCheckedAt,
          messageId: row.messageId,
          status: row.status,
        });
      } catch (error: any) {
        this.logger.warn(`[Mail] 발송처 조회 실패(무시): ${error?.message}`);
      }
    }
    return { ...this.view(row), ...this.content(row) };
  }

  /**
   * 통합 전에 각 서비스가 발송처로 직접 보낸 메일. 서비스들이 그때의 발송처 id 를
   * 기록에 갖고 있어, 우리 표에 없으면 발송처에서 찾아 같은 모양으로 돌려준다.
   */
  private async legacy(id: string) {
    if (!this.provider.isConfigured()) throw new NotFoundException('메일을 찾을 수 없습니다.');
    let remote: Awaited<ReturnType<MailProvider['fetch']>>;
    try {
      remote = await this.provider.fetch(id);
    } catch {
      throw new BadGatewayException('발송 기록을 조회하지 못했습니다.');
    }
    if (!remote) throw new NotFoundException('메일을 찾을 수 없습니다.');
    return {
      id,
      status: remote.status ?? 'accepted',
      messageId: remote.messageId,
      error: null,
      createdAt: remote.createdAt,
      sentAt: remote.createdAt,
      lastEventAt: null,
      from: remote.from,
      to: remote.to,
      cc: remote.cc,
      subject: remote.subject,
      text: remote.text,
      html: remote.html,
      attachments: null,
      legacy: true,
    };
  }

  /** 발송처 웹훅 한 건을 반영하고, 보낸 서비스에 알린다 */
  async handleProviderWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ) {
    let event: MailProviderEvent | null;
    try {
      event = this.provider.parseWebhook(rawBody, headers);
    } catch {
      throw new BadRequestException('웹훅 서명이 올바르지 않습니다.');
    }
    if (!event) return { received: true };
    const row = await this.messages.findOneBy({ providerId: event.providerId });
    // 통합 전에 서비스가 직접 보낸 메일의 이벤트도 여기로 온다.
    if (!row) return { received: true };

    const newer = !row.lastEventAt || row.lastEventAt < event.occurredAt;
    if (newer && !regresses(row.status, event.status)) row.status = event.status;
    if (newer) row.lastEventAt = event.occurredAt;
    if (event.messageId && !row.messageId) row.messageId = event.messageId;
    await this.messages.update(row.id, {
      status: row.status,
      lastEventAt: row.lastEventAt,
      messageId: row.messageId,
    });

    // 순서가 뒤바뀌어 와도 그대로 넘긴다 — 받는 쪽이 `occurredAt` 으로 가린다.
    this.webhooks.dispatchEvent(
      row.ownerUserId,
      `mail.${event.status}`,
      `evt_${event.eventId}`,
      {
        id: row.id,
        status: event.status,
        messageId: row.messageId,
        // 한 소유자의 여러 서비스가 같은 콜백을 받는다. 자기 메일인지는 이 키로 가린다.
        idempotencyKey: row.idempotencyKey,
        occurredAt: event.occurredAt.toISOString(),
      },
      event.occurredAt,
    );
    return { received: true };
  }

  private view(row: MailMessage) {
    return {
      id: row.id,
      status: row.status,
      messageId: row.messageId ?? null,
      error: row.error ?? null,
      createdAt: row.createdAt,
      sentAt: row.sentAt ?? null,
      lastEventAt: row.lastEventAt ?? null,
    };
  }

  private content(row: MailMessage) {
    return {
      from: row.fromAddress,
      to: row.toAddresses,
      cc: row.ccAddresses,
      subject: row.subject,
      text: row.text,
      html: row.html,
      attachments: row.attachments,
    };
  }
}
