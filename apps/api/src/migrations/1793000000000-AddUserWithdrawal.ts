import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserWithdrawal1793000000000 implements MigrationInterface {
  name = 'AddUserWithdrawal1793000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // NULL with status WITHDRAWN means the status was changed by hand and the cleanup has not run yet.
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN "withdrawnAt" timestamptz`);
    await queryRunner.query(`CREATE INDEX "IDX_users_withdrawnAt" ON "users" ("withdrawnAt") WHERE "withdrawnAt" IS NOT NULL`);
    // Kept apart from users so the live account row holds no personal data after withdrawal.
    await queryRunner.query(`CREATE TABLE "withdrawn_user_archives" (
      "userId" uuid PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
      "name" varchar,
      "email" varchar,
      "phone" varchar,
      "reason" varchar NOT NULL,
      "retainUntil" timestamptz NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_withdrawn_user_archives_retainUntil" ON "withdrawn_user_archives" ("retainUntil")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "withdrawn_user_archives"`);
    await queryRunner.query(`DROP INDEX "IDX_users_withdrawnAt"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "withdrawnAt"`);
  }
}
