import { BaseEntity, Entity, PrimaryColumn, Column, CreateDateColumn } from 'typeorm';

/**
 * 탈퇴 회원 중 결제 기록이 있는 사람의 최소 연락처(분리보관).
 * 전자상거래법상 대금결제 기록 보관(5년) 근거로만 남기고, 기한이 지나면 지운다.
 * 🔴 BaseEntity 를 상속해야 한다 — AdminJS 가 DataSource 의 엔티티를 전부 자동 등록하는데,
 *    어댑터가 `Model.getRepository()` 를 불러 상속하지 않으면 API 가 기동하지 못한다(2026-12-10 배포 실패).
 */
@Entity('withdrawn_user_archives')
export class WithdrawnUserArchive extends BaseEntity {
  @PrimaryColumn('uuid')
  userId: string;

  @Column({ type: 'varchar', nullable: true })
  name: string | null;

  @Column({ type: 'varchar', nullable: true })
  email: string | null;

  @Column({ type: 'varchar', nullable: true })
  phone: string | null;

  @Column({ type: 'varchar' })
  reason: string;

  @Column({ type: 'timestamptz' })
  retainUntil: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
