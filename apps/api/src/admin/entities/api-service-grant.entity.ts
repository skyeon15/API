import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import type { Relation } from 'typeorm';
import { User } from '../../users/entities/user.entity.js';

/**
 * 회원별로 열어 준 API(`service-registry.ts` 의 value).
 *
 * 키의 `allowedServices` 는 «이 키로 무엇을 쓸지»이고 회원 본인이 고른다. 이 표는
 * «이 회원이 무엇을 쓸 수 있는지»이고 관리자만 고친다. 호출할 때 둘 다 본다 —
 * 여기서 빼면 이미 발급된 키도 바로 막힌다.
 */
@Entity('api_service_grants')
@Unique('UQ_api_service_grants_user_service', ['userId', 'service'])
export class ApiServiceGrant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  @Column({ type: 'varchar', length: 50 })
  service: string;

  /** 열어 준 관리자. 도입 때 기존 키에서 옮겨 온 행은 null */
  @Column({ type: 'uuid', nullable: true })
  grantedByUserId: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
