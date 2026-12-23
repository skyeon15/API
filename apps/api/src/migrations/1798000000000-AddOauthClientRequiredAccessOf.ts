import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOauthClientRequiredAccessOf1798000000000 implements MigrationInterface {
  name = 'AddOauthClientRequiredAccessOf1798000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 로그인 통과 요건이 «그 서비스의 관리자만»(requiredAdminOf, 1796)에서 «그 서비스에 접근 허용된
    // 사람(관리자 포함)» 으로 넓어져 이름을 맞춘 새 컬럼이다.
    // 옛 컬럼은 이름을 바꾸지 않고 그대로 둔다 — 무중단 배포 중에는 옛 컨테이너가 아직
    // "requiredAdminOf" 를 SELECT 하므로, 여기서 RENAME/DROP 하면 교체되는 동안 SSO 클라이언트
    // 조회가 전부 실패한다. 옛 컬럼은 쓴 적이 없어(전부 NULL) 옮길 값도 없다. 삭제는 이 판이
    // 운영에 자리 잡은 뒤의 마이그레이션에서 한다.
    await queryRunner.query(`
      ALTER TABLE "oauth_clients"
        ADD COLUMN IF NOT EXISTS "requiredAccessOf" character varying NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" DROP COLUMN IF EXISTS "requiredAccessOf"`,
    );
  }
}
