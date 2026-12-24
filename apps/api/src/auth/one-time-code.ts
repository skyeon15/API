import { BadRequestException, HttpException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { Redis } from 'ioredis';
import { rateLimitIp } from '../common/utils/client-ip.util.js';
import {
  CANCEL_EMAIL_CODE,
  CONSUME_EMAIL_CODE,
  CONSUME_TICKET,
  ISSUE_TICKET,
  READY_EMAIL_CODE,
  RESERVE_EMAIL_CODE,
} from './email-auth.scripts.js';

const CODE_TTL = 5 * 60;
const HOUR = 60 * 60;
const INVALID_CODE = '인증코드가 올바르지 않거나 만료되었습니다. 다시 요청해주세요.';

interface Channel {
  /** Redis 키 구분. `<kind>-auth:*` — 수단이 다르면 코드와 한도를 함께 쓰지 않는다 */
  kind: 'email' | 'sms';
  isConfigured: () => boolean;
  /** 시간당 발송 한도. dailyPerTarget 은 받는 곳 하나의 하루 한도 */
  limits: () => { perIp: number; perTarget: number; dailyPerTarget?: number; global: number };
  unavailable: string;
  deliveryFailed: string;
}

/** 환경변수로 조절하는 전체 발송 한도. 잘못된 값이면 기본값을 쓴다. */
export function hourlyLimit(value: string | undefined, fallback: number) {
  const parsed = Number(value || fallback);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const otpSecret = () => process.env.API_EMAIL_OTP_SECRET || process.env.API_JWT_SECRET || '';

/**
 * 일회용 6자리 코드의 발급·확인. 이메일·문자 로그인이 함께 쓴다.
 * 5분·5회·1회용이고 HMAC 만 저장하며, 요청한 브라우저·용도·사용자에 묶는다.
 * Redis 를 쓸 수 없으면 거부한다(메모리 폴백 없음).
 */
export class OneTimeCodes {
  constructor(private readonly redis: Redis, private readonly channel: Channel) {}

  private digest(...parts: string[]) {
    return createHmac('sha256', otpSecret()).update(JSON.stringify(parts)).digest('hex');
  }

  private key(name: string, value?: string) {
    return `${this.channel.kind}-auth:${name}${value === undefined ? '' : `:${value}`}`;
  }

  private activeKey(target: string, purpose: string, userId: string) {
    return this.key('active', this.digest('identity', target, purpose, userId));
  }

  private async evaluate(script: string, keys: string[], args: (string | number)[]) {
    if (!this.channel.isConfigured() || this.redis.status !== 'ready') {
      throw new ServiceUnavailableException(this.channel.unavailable);
    }
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        this.redis.eval(script, keys.length, ...keys, ...args),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis timeout')), 3000);
        }),
      ]);
    } catch {
      throw new ServiceUnavailableException(this.channel.unavailable);
    } finally {
      clearTimeout(timer!);
    }
  }

  /** 한도를 차감하고 코드를 만들어 `deliver` 로 보낸다. 보내지 못하면 코드를 버린다. */
  async issue(params: {
    target: string; ip: string; purpose: string; userId?: string; fixedCode?: string | null;
    deliver: (code: string, challengeId: string) => Promise<void>;
  }) {
    const { target, ip, purpose, userId = '' } = params;
    const { kind } = this.channel;
    const challengeId = randomBytes(32).toString('hex');
    const binding = randomBytes(32).toString('hex');
    const code = params.fixedCode ?? randomInt(0, 1_000_000).toString().padStart(6, '0');
    const challengeKey = this.key('challenge', challengeId);
    const activeKey = this.activeKey(target, purpose, userId);
    const targetDigest = this.digest(kind, target);
    const limits = this.channel.limits();
    const rates: [string, number, number][] = [
      [this.key('send-ip', this.digest('ip', rateLimitIp(ip))), limits.perIp, HOUR],
      [this.key(`send-${kind}`, targetDigest), limits.perTarget, HOUR],
      [this.key('send-global'), limits.global, HOUR],
    ];
    if (limits.dailyPerTarget) {
      rates.push([this.key(`send-${kind}-day`, targetDigest), limits.dailyPerTarget, 24 * HOUR]);
    }
    const result = await this.evaluate(RESERVE_EMAIL_CODE, [
      this.key('cooldown', targetDigest), activeKey, challengeKey, ...rates.map(([key]) => key),
    ], [challengeId, JSON.stringify({
      email: target, purpose, userId, attempts: 0, ready: false,
      binding: this.digest('binding', binding),
      digest: this.digest('code', challengeId, code),
    }), CODE_TTL, ...rates.flatMap(([, limit, window]) => [limit, window])]) as number[];
    if (result[0] !== 1) this.rateLimited(result[1]);

    try {
      await params.deliver(code, challengeId);
      const ready = await this.evaluate(READY_EMAIL_CODE, [challengeKey, activeKey], [challengeId]);
      if (ready !== 1) throw new Error('Challenge expired');
    } catch {
      await this.evaluate(CANCEL_EMAIL_CODE, [challengeKey, activeKey], [challengeId]).catch(() => {});
      throw new ServiceUnavailableException(this.channel.deliveryFailed);
    }
    return { challengeId, binding, expiresIn: CODE_TTL, retryAfter: 60 };
  }

  /** 코드가 맞으면 써 버리고 돌아간다. 아니면 던진다. */
  async consume(
    input: { code?: unknown; challengeId?: unknown }, binding: unknown,
    params: { target: string; ip: string; purpose: string; userId?: string },
  ) {
    const { target, ip, purpose, userId = '' } = params;
    if (typeof input.code !== 'string' || !/^\d{6}$/.test(input.code) ||
      typeof input.challengeId !== 'string' || !/^[a-f0-9]{64}$/.test(input.challengeId) ||
      typeof binding !== 'string' || !/^[a-f0-9]{64}$/.test(binding)) {
      throw new BadRequestException(INVALID_CODE);
    }
    const result = await this.evaluate(CONSUME_EMAIL_CODE, [
      this.key('challenge', input.challengeId),
      this.activeKey(target, purpose, userId),
      this.key('verify-ip', this.digest('ip', rateLimitIp(ip))),
    ], [input.challengeId, this.digest('binding', binding),
      this.digest('code', input.challengeId, input.code), purpose, userId, target]) as number[];
    if (result[0] === -1) this.rateLimited(result[1]);
    if (result[0] !== 1) throw new BadRequestException(INVALID_CODE);
  }

  /** `owner` 만 한 번 쓸 수 있는 표를 만든다. 표 자체는 저장하지 않고 HMAC 만 열쇠로 쓴다. */
  async issueTicket(owner: string, value: string, ttl: number) {
    const ticket = randomBytes(32).toString('hex');
    await this.evaluate(ISSUE_TICKET, [this.ticketKey(owner, ticket)], [value, ttl]);
    return ticket;
  }

  /** 표를 써 버리고 담아 둔 값을 돌려준다. 없거나 만료됐거나 남의 표면 null. */
  async consumeTicket(owner: string, ticket: unknown): Promise<string | null> {
    if (typeof ticket !== 'string' || !/^[a-f0-9]{64}$/.test(ticket)) return null;
    return await this.evaluate(CONSUME_TICKET, [this.ticketKey(owner, ticket)], []) as string | null;
  }

  private ticketKey(owner: string, ticket: string) {
    return this.key('ticket', this.digest('ticket', owner, ticket));
  }

  private rateLimited(retryAfter: number): never {
    throw new HttpException({
      message: '인증 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
      retryAfter: Math.max(1, retryAfter),
    }, 429);
  }
}
