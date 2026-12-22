import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLegalConsents1795000000000 implements MigrationInterface {
  name = 'AddLegalConsents1795000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "legal_consents" (
      "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "service" varchar NOT NULL,
      "document" varchar NOT NULL,
      "version" varchar NOT NULL,
      "kind" varchar NOT NULL,
      "method" varchar NOT NULL,
      "ip" varchar,
      "userAgent" varchar,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_legal_consents_user_doc_version" ON "legal_consents" ("userId", "service", "document", "version")`,
    );
    // Append-only: the latest row per (userId, service) is the current state.
    await queryRunner.query(`CREATE TABLE "marketing_consents" (
      "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
      "service" varchar NOT NULL,
      "agreed" boolean NOT NULL,
      "method" varchar NOT NULL,
      "ip" varchar,
      "userAgent" varchar,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_marketing_consents_user_service" ON "marketing_consents" ("userId", "service", "createdAt")`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "marketing_consents"`);
    await queryRunner.query(`DROP TABLE "legal_consents"`);
  }
}
