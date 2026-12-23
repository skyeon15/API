import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Unique,
  BaseEntity,
} from 'typeorm';
import { User } from '../../users/entities/user.entity.js';

/**
 * 서비스(SSO 클라이언트)별 접근 허용 — «관리자는 아니지만 이 전산을 쓸 수 있는 사람».
 *
 * 전산마다 따로 준다(전 전산 공통 «직원» 그룹이 아니다). 연동 서비스는
 * `GET /auth/userinfo` 의 `hasServiceAccess`(관리자이거나 이 목록에 있음)로 판별해 스스로 막는다.
 * 플랫폼은 이 목록으로 로그인·토큰 발급을 막지 않는다 — 미허용 회원도 로그인은 되어야
 * 서비스가 그 사람을 회원 목록에 띄우고 관리자가 허용할 수 있다.
 */
@Entity('oauth_client_access')
@Unique(['clientId', 'userId'])
export class OauthClientAccess extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // oauth_clients.clientId (uuid PK 가 아니라 토큰 aud 에 실리는 문자열 id)
  @Column()
  clientId: string;

  @Column()
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @CreateDateColumn()
  createdAt: Date;
}
