import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOauthClientRequiredAdminOf1796000000000 implements MigrationInterface {
  name = 'AddOauthClientRequiredAdminOf1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 로그인 통과 요건. 적힌 서비스(oauth_clients.clientId)의 관리자(oauth_client_admins)만
    // 이 클라이언트로 로그인할 수 있다. 비어 있으면(기존 클라이언트 전부) 종전대로 누구나 통과한다.
    await queryRunner.query(`
      ALTER TABLE "oauth_clients"
        ADD COLUMN IF NOT EXISTS "requiredAdminOf" character varying NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" DROP COLUMN IF EXISTS "requiredAdminOf"`,
    );
  }
}
