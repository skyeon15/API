import { MigrationInterface, QueryRunner } from 'typeorm';

export class DropOauthClientRequiredAdminOf1799000000000 implements MigrationInterface {
  name = 'DropOauthClientRequiredAdminOf1799000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1796 에서 만든 옛 통과 요건 컬럼. 1798 의 "requiredAccessOf" 로 대체됐고 쓴 적이 없다(전부 NULL).
    // 1798 과 같은 배포에서 지우지 않은 것은 교체 중인 옛 컨테이너가 이 컬럼을 SELECT 했기 때문이다 —
    // 이제 운영에 이 컬럼을 읽는 코드가 없다.
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" DROP COLUMN IF EXISTS "requiredAdminOf"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "oauth_clients"
        ADD COLUMN IF NOT EXISTS "requiredAdminOf" character varying NULL
    `);
  }
}
