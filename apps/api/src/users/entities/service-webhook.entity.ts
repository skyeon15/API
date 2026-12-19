import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  BaseEntity,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { User } from './user.entity.js';

/** 플랫폼이 연동 서비스에 쏘는 이벤트 종류 */
export const SERVICE_WEBHOOK_EVENTS = [
  'payment.paid',
  'payment.failed',
  'payment.refunded',
  // 차지백. **`disputed` 는 돈이 아직 돌아오지 않은 상태**다(카드사가 붙들고 있다) —
  // 이겨서 되돌아올 수도 있으므로 서비스는 «판정 보류»로 다루고, 확정은 `dispute_closed`
  // 의 `status`(paid = 이김 / cancelled = 짐)로 가른다.
  'payment.disputed',
  'payment.dispute_closed',
] as const;

export type ServiceWebhookEvent = (typeof SERVICE_WEBHOOK_EVENTS)[number];

/**
 * 메일 전달 상태 이벤트. 결제 이벤트와 달리 **`events` 에 적어 둔 것만** 받는다 —
 * 빈 배열(«전부»)로 등록해 둔 기존 결제 콜백에 모르는 이벤트가 흘러들지 않게 한다.
 */
export const MAIL_WEBHOOK_EVENTS = [
  'mail.accepted',
  'mail.delivered',
  'mail.delayed',
  'mail.bounced',
  'mail.complained',
  'mail.failed',
] as const;

/**
 * 결제 결과를 되돌려 받을 연동 서비스의 주소.
 *
 * 구독 단위가 **서비스(=API 키 소유자)** 인 이유: 키는 유출되면 갈아끼우는 물건이라
 * 거기 매달아 두면 키를 새로 발급할 때마다 웹훅이 조용히 끊긴다.
 */
@Entity('service_webhooks')
export class ServiceWebhook extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Column({ type: 'varchar' })
  url: string;

  /** 서명(HMAC-SHA256) 키. 만든 직후 한 번만 평문으로 보여준다 */
  @Column({ type: 'varchar' })
  secret: string;

  /** 받을 이벤트. **빈 배열이면 전부** 받는다 */
  @Column('text', { array: true, default: '{}' })
  events: string[];

  @Column({ default: true })
  isActive: boolean;

  // ── 마지막 배달 결과. 서비스가 안 받고 있는 것을 여기서만 알 수 있다 ──
  @Column({ type: 'int', nullable: true })
  lastStatus: number | null;

  @Column({ type: 'varchar', nullable: true })
  lastError: string | null;

  @Column({ type: 'timestamp', nullable: true })
  lastDeliveredAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
