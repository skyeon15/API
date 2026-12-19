import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMailMessages1794000000000 implements MigrationInterface {
  name = 'AddMailMessages1794000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "mail_messages" (
      "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
      "ownerUserId" uuid NOT NULL,
      "provider" varchar NOT NULL,
      "providerId" varchar,
      "idempotencyKey" varchar(255),
      "status" varchar NOT NULL DEFAULT 'sending',
      "fromAddress" varchar NOT NULL,
      "toAddresses" text[] NOT NULL,
      "ccAddresses" text[] NOT NULL DEFAULT '{}',
      "bccAddresses" text[] NOT NULL DEFAULT '{}',
      "replyTo" text[] NOT NULL DEFAULT '{}',
      "subject" text NOT NULL,
      "text" text,
      "html" text,
      "attachments" jsonb,
      "messageId" varchar(998),
      "error" varchar,
      "lastEventAt" timestamptz,
      "providerCheckedAt" timestamptz,
      "sentAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_mail_messages_ownerUserId" ON "mail_messages" ("ownerUserId")`);
    await queryRunner.query(`CREATE INDEX "IDX_mail_messages_providerId" ON "mail_messages" ("providerId")`);
    // One service cannot send the same idempotency key twice; keys of different services never collide.
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_mail_messages_owner_idempotency" ON "mail_messages" ("ownerUserId", "idempotencyKey") WHERE "idempotencyKey" IS NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "mail_messages"`);
  }
}
