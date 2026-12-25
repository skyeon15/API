import {
  BaseEntity,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * 약관 동의·방침 고지 기록. «누가 어느 서비스의 어느 문서 몇 판을 언제 봤는가» 한 줄이다.
 *
 * 🔴 실제로 화면에 보여 주고 사용자가 버튼을 누른 사건만 적는다. 보여 주지 않은 문서를
 *    «간주»로 채워 넣으면 분쟁 때 쓸 수 없는 기록이 된다.
 */
@Entity('legal_consents')
@Index(['userId', 'service', 'document', 'version'], { unique: true })
export class LegalConsent extends BaseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  userId: string;

  /** legal/index.json 의 서비스 id (`platform`, 그 밖에는 OAuth clientId 와 같다) */
  @Column()
  service: string;

  /** 문서 id (`terms`, `privacy` …) */
  @Column()
  document: string;

  /** 시행일 `YYYY-MM-DD` = 판 번호 */
  @Column()
  version: string;

  /** `agree` 동의가 필요한 문서 · `notice` 고지 대상(개인정보처리방침) */
  @Column()
  kind: string;

  /**
   * 어느 화면에서 받았는가. `login` 로그인 화면의 안내를 보고 로그인 · `signup` 가입 완료 ·
   * `sso_connect` 서비스 첫 연결 화면에서 직접 체크
   */
  @Column()
  method: string;

  @Column({ type: 'varchar', nullable: true })
  ip: string | null;

  @Column({ type: 'varchar', nullable: true })
  userAgent: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
