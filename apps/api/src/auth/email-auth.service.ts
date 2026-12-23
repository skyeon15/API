import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { Not, Repository } from 'typeorm';
import { z } from 'zod';
import { User, UserStatus } from '../users/entities/user.entity.js';
import { UserSocialAccount } from './entities/user-social-account.entity.js';
import { RefreshToken } from './entities/refresh-token.entity.js';
import { MAIL_PROVIDER, type MailProvider } from '../mail/providers/mail-provider.js';
import { hourlyLimit, OneTimeCodes, otpSecret } from './one-time-code.js';

type Purpose = 'login' | 'link';
const emailSchema = z.string().trim().max(254).email().transform((v) => v.toLowerCase());

@Injectable()
export class EmailAuthService {
  private readonly codes: OneTimeCodes;

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @Inject('REDIS_CLIENT') redis: Redis,
    @Inject(MAIL_PROVIDER) private readonly mail: MailProvider,
  ) {
    this.codes = new OneTimeCodes(redis, {
      kind: 'email',
      isConfigured: () => this.isConfigured(),
      limits: () => ({
        perIp: 30, perTarget: 5, global: hourlyLimit(process.env.API_EMAIL_OTP_HOURLY_LIMIT, 300),
      }),
      unavailable: '이메일 인증을 잠시 사용할 수 없습니다.',
      deliveryFailed: '인증 메일을 보내지 못했습니다. 잠시 후 다시 시도해주세요.',
    });
  }

  private from() {
    return (process.env.API_MAIL_FROM || process.env.API_RESEND_FROM || '').trim();
  }

  isConfigured() {
    return Boolean(
      this.mail.isConfigured() &&
      this.from() &&
      otpSecret().length >= 32,
    );
  }

  private email(value: unknown) {
    const parsed = emailSchema.safeParse(value);
    if (!parsed.success) throw new BadRequestException('올바른 이메일 주소를 입력해주세요.');
    return parsed.data;
  }

  // PG reviewers cannot read our mailbox, so one designated account signs in with a
  // fixed code. Login only: a fixed code must never prove ownership when linking.
  // Clearing either variable (or a malformed code) turns it off.
  private reviewCode(email: string, purpose: Purpose) {
    const reviewEmail = process.env.API_REVIEW_LOGIN_EMAIL?.trim().toLowerCase();
    const code = process.env.API_REVIEW_LOGIN_CODE?.trim() || '';
    return purpose === 'login' && reviewEmail && email === reviewEmail && /^\d{6}$/.test(code)
      ? code : null;
  }

  async requestCode(value: unknown, ip: string, purpose: Purpose, userId = '') {
    const email = this.email(value);
    if (purpose === 'link') await this.requireActiveUser(userId);
    const reviewCode = this.reviewCode(email, purpose);
    return this.codes.issue({
      target: email, ip, purpose, userId, fixedCode: reviewCode,
      deliver: async (code, challengeId) => {
        // The review account gets no mail; rate limits and the challenge still apply.
        if (reviewCode) return;
        const intent = purpose === 'link' ? '로그인 이메일 연결' : '로그인';
        const text = `파란대나무숲 ${intent} 인증코드: ${code}\n\n5분 안에 요청한 화면에 입력해주세요.\n본인이 요청하지 않았다면 이 메일을 무시해주세요. 인증코드를 다른 사람에게 알려주지 마세요.`;
        // Sent straight through the provider, not MailService: a login code must not be stored.
        const sent = await this.mail.send({
          from: this.from(), to: [email], subject: `[파란대나무숲] ${intent} 인증코드`, text,
          idempotencyKey: `email-login/${challengeId}`,
        });
        if (!sent.ok) throw new Error('Email delivery rejected');
      },
    });
  }

  async verifyCode(
    input: { email?: unknown; code?: unknown; challengeId?: unknown },
    binding: unknown, ip: string, purpose: Purpose, userId = '',
  ) {
    const email = this.email(input.email);
    await this.codes.consume(input, binding, { target: email, ip, purpose, userId });
    return email;
  }

  async login(email: string) {
    const owner = await this.users.findOneBy({ loginEmail: email });
    if (owner) {
      if (owner.status !== UserStatus.ACTIVE) throw new UnauthorizedException('로그인할 수 없는 계정입니다.');
      return owner.id;
    }
    // A profile email is editable contact information, never proof of account ownership.
    const existing = await this.users.createQueryBuilder('user')
      .where('LOWER(TRIM(user.email)) = :email', { email }).getOne();
    if (existing) {
      throw new ConflictException('기존 로그인 수단으로 로그인한 뒤 프로필에서 이메일 로그인을 연결해주세요.');
    }
    try {
      const user = await this.users.save(this.users.create({
        email, loginEmail: email, name: '', phoneVerified: false,
      }));
      return user.id;
    } catch (error) {
      if (error?.code === '23505') {
        throw new ConflictException('이미 사용 중인 이메일입니다. 로그인을 다시 시도해주세요.');
      }
      throw error;
    }
  }

  async link(userId: string, email: string) {
    try {
      await this.users.manager.transaction(async (manager) => {
        const user = await manager.findOne(User, {
          where: { id: userId }, lock: { mode: 'pessimistic_write' },
        });
        if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
        const owner = await manager.findOneBy(User, { loginEmail: email, id: Not(userId) });
        if (owner) throw new ConflictException('이미 다른 계정에 연결된 이메일입니다.');
        await manager.update(User, userId, { loginEmail: email });
        await manager.createQueryBuilder().delete().from(RefreshToken)
          .where('"userId" = :userId AND "sessionExpiresAt" IS NOT NULL', { userId }).execute();
      });
    } catch (error) {
      if (error?.code === '23505') throw new ConflictException('이미 다른 계정에 연결된 이메일입니다.');
      throw error;
    }
  }

  async unlink(userId: string) {
    await this.users.manager.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId }, lock: { mode: 'pessimistic_write' },
      });
      if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
      if (!user.loginEmail) return;
      if (await manager.countBy(UserSocialAccount, { userId }) === 0) {
        throw new BadRequestException('최소 하나 이상의 로그인 수단이 필요합니다.');
      }
      await manager.update(User, userId, { loginEmail: null });
      await manager.createQueryBuilder().delete().from(RefreshToken)
        .where('"userId" = :userId AND "sessionExpiresAt" IS NOT NULL', { userId }).execute();
    });
  }

  private async requireActiveUser(userId: string) {
    const user = await this.users.findOneBy({ id: userId });
    if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
  }
}
