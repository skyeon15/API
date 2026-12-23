import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddOauthClientAccess1797000000000 implements MigrationInterface {
  name = 'AddOauthClientAccess1797000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 서비스(SSO 클라이언트)별 접근 허용. 관리자(oauth_client_admins)와 같은 모양이다.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "oauth_client_access" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "clientId" character varying NOT NULL,
        "userId" uuid NOT NULL,
        "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
        CONSTRAINT "PK_oauth_client_access" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_oauth_client_access_client_user" UNIQUE ("clientId", "userId"),
        CONSTRAINT "FK_oauth_client_access_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_oauth_client_access_client" FOREIGN KEY ("clientId")
          REFERENCES "oauth_clients"("clientId") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_oauth_client_access_client" ON "oauth_client_access" ("clientId")`,
    );
    // 승인제 표시. 관리 콘솔이 접근 허용 목록을 보여줄지만 정한다 — 로그인은 막지 않는다.
    await queryRunner.query(`
      ALTER TABLE "oauth_clients"
        ADD COLUMN IF NOT EXISTS "requireApproval" boolean NOT NULL DEFAULT false
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "oauth_clients" DROP COLUMN IF EXISTS "requireApproval"`,
    );
    await queryRunner.query(`DROP TABLE IF EXISTS "oauth_client_access"`);
  }
}
