import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddApiServiceGrants1800000000000 implements MigrationInterface {
  name = 'AddApiServiceGrants1800000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "api_service_grants" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "userId" uuid NOT NULL,
        "service" character varying(50) NOT NULL,
        "grantedByUserId" uuid NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_api_service_grants" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_api_service_grants_user_service" UNIQUE ("userId", "service"),
        CONSTRAINT "FK_api_service_grants_user" FOREIGN KEY ("userId")
          REFERENCES "users"("id") ON DELETE CASCADE
      )
    `);
    // 지금 쓰고 있는 키가 끊기지 않게, 키에 켜져 있던 서비스를 소유자의 권한으로 옮긴다.
    await queryRunner.query(`
      INSERT INTO "api_service_grants" ("userId", "service")
      SELECT DISTINCT k."userId", s.service
      FROM "api_keys" k CROSS JOIN LATERAL unnest(k."allowedServices") AS s(service)
      WHERE k."userId" IS NOT NULL
      ON CONFLICT DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "api_service_grants"`);
  }
}
