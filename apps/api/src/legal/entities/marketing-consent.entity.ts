import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * 마케팅 정보 수신 동의 이력. 덮어쓰지 않고 쌓는다 — 가장 최근 줄이 현재 상태이고,
 * «언제 동의했고 언제 철회했는가»가 그대로 남는다.
 */
@Entity('marketing_consents')
@Index(['userId', 'service', 'createdAt'])
export class MarketingConsent extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  userId: string;

  /** legal/index.json 의 서비스 id (= OAuth clientId) */
  @Column()
  service: string;

  @Column()
  agreed: boolean;

  /** `sso_connect` 동의 화면 · `settings` 내 정보의 수신 설정 */
  @Column()
  method: string;

  @Column({ type: 'varchar', nullable: true })
  ip: string | null;

  @Column({ type: 'varchar', nullable: true })
  userAgent: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
