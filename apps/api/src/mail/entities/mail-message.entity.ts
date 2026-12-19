import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { MailStatus } from '../providers/mail-provider.js';

/**
 * 플랫폼을 거쳐 나간 메일 한 통.
 *
 * 발송처가 발송 건 조회를 제공하지 않아도 상태·본문을 돌려줄 수 있게 여기 남긴다.
 * `id` 가 연동 서비스에 내주는 메일 id 이고, `providerId` 는 밖으로 나가지 않는다.
 */
@Entity('mail_messages')
@Index('UQ_mail_messages_owner_idempotency', ['ownerUserId', 'idempotencyKey'], {
  unique: true,
  where: '"idempotencyKey" IS NOT NULL',
})
export class MailMessage extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** 보낸 서비스(=API 키 소유자) */
  @Index('IDX_mail_messages_ownerUserId')
  @Column({ type: 'uuid' })
  ownerUserId: string;

  @Column({ type: 'varchar' })
  provider: string;

  @Index('IDX_mail_messages_providerId')
  @Column({ type: 'varchar', nullable: true })
  providerId: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  idempotencyKey: string | null;

  @Column({ type: 'varchar', default: 'sending' })
  status: MailStatus;

  @Column({ type: 'varchar' })
  fromAddress: string;

  @Column('text', { array: true })
  toAddresses: string[];

  @Column('text', { array: true, default: '{}' })
  ccAddresses: string[];

  @Column('text', { array: true, default: '{}' })
  bccAddresses: string[];

  @Column('text', { array: true, default: '{}' })
  replyTo: string[];

  @Column({ type: 'text' })
  subject: string;

  @Column({ type: 'text', nullable: true })
  text: string | null;

  @Column({ type: 'text', nullable: true })
  html: string | null;

  /** 첨부는 내용 없이 이름·크기만 남긴다 */
  @Column({ type: 'jsonb', nullable: true })
  attachments: { filename: string; size: number; contentId?: string }[] | null;

  /** RFC 5322 Message-ID 헤더. 답장 스레드를 잇는 데 쓴다 */
  @Column({ type: 'varchar', length: 998, nullable: true })
  messageId: string | null;

  @Column({ type: 'varchar', nullable: true })
  error: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastEventAt: Date | null;

  /** 발송처에 상태를 마지막으로 물어본 때(조회 폭주 방지) */
  @Column({ type: 'timestamptz', nullable: true })
  providerCheckedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
