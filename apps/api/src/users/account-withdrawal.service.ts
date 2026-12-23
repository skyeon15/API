import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DataSource, EntityManager, LessThan } from 'typeorm';
import { User, UserRole, UserStatus } from './entities/user.entity.js';
import { WithdrawnUserArchive } from './entities/withdrawn-user-archive.entity.js';
import { PaymentTransaction } from './entities/payment-transaction.entity.js';
import { PaymentMethod } from './entities/payment-method.entity.js';
import { PayappSeller } from './entities/payapp-seller.entity.js';
import { ServiceWebhook } from './entities/service-webhook.entity.js';
import { ApiKey } from '../admin/entities/api-key.entity.js';
import { ApiServiceGrant } from '../admin/entities/api-service-grant.entity.js';
import { RefreshToken } from '../auth/entities/refresh-token.entity.js';
import { UserSocialAccount } from '../auth/entities/user-social-account.entity.js';
import { OauthGrant, GrantStatus } from '../auth/entities/oauth-grant.entity.js';
import { OauthClientAdmin } from '../auth/entities/oauth-client-admin.entity.js';
import { OauthClientAccess } from '../auth/entities/oauth-client-access.entity.js';
import { PaymentService } from './payment.service.js';
import { StripeService } from './stripe.service.js';

/** 전자상거래법 «대금결제 및 재화 등의 공급에 관한 기록» 보관 기간 */
const PAYMENT_RECORD_RETENTION_YEARS = 5;
const WITHDRAWN_NAME = '탈퇴한 회원';
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

type CardToRelease = Pick<PaymentMethod, 'id' | 'provider' | 'billingKey'>;

/**
 * 회원 탈퇴. 계정 행은 지우지 않고(연동 서비스·결제 기록이 id 로 매달려 있다) 개인정보만 비운다.
 *
 * - 최소 연락처(이름·메일·전화)는 언제나 `withdrawn_user_archives` 에 5년 분리보관하고 기한이 지나면 지운다.
 *   플랫폼에 결제 기록이 없어도 연동 서비스의 주문이 있을 수 있어서다(2026-12-10 사용자 결정).
 * - 연동 서비스는 `/sso/members/withdrawn` 으로 탈퇴자를 가져가 자기 데이터를 정리한다.
 *   그래서 동의(oauth_grants)는 지우지 않고 REVOKED 로 남긴다 — 지우면 어느 서비스 회원이었는지 잃는다.
 * - DB 에서 상태만 WITHDRAWN 으로 바꾼 계정(withdrawnAt 없음)도 주기 점검이 같은 처리로 마무리한다.
 */
@Injectable()
export class AccountWithdrawalService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountWithdrawalService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dataSource: DataSource,
    private readonly payments: PaymentService,
    private readonly stripe: StripeService,
  ) {}

  onModuleInit() {
    // 기동 직후 한 번, 이후 주기적으로. 여러 번 돌아도 결과가 같다.
    setTimeout(() => void this.sweep(), 30_000).unref();
    this.timer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** 탈퇴 화면에 보여 줄 것: 함께 끊기는 서비스, 결제 기록 보관 여부, 막히는 이유 */
  async preview(userId: string) {
    const m = this.dataSource.manager;
    const services = await m.createQueryBuilder(OauthGrant, 'grant')
      .innerJoin('grant.client', 'client')
      .select(['client.clientId AS "clientId"', 'client.clientName AS "clientName"'])
      .where('grant.userId = :userId', { userId })
      .andWhere('grant.status = :status', { status: GrantStatus.ACTIVE })
      .orderBy('client.clientName', 'ASC')
      .getRawMany<{ clientId: string; clientName: string }>();
    const cards = await m.count(PaymentMethod, { where: { userId, isActive: true } });
    return {
      services,
      cards,
      keepsPaymentRecords: await this.hasPaymentRecords(m, userId),
      blockedReason: await this.operatorReason(m, userId),
    };
  }

  /** 본인 요청 탈퇴 */
  async withdraw(userId: string): Promise<void> {
    await this.complete(userId, false);
  }

  private async complete(userId: string, fromSweep: boolean): Promise<void> {
    let cards: CardToRelease[] = [];
    let stripeCustomerId: string | null = null;
    let keepsPaymentRecords = false;

    await this.dataSource.transaction(async (m) => {
      const user = await m.findOne(User, { where: { id: userId }, lock: { mode: 'pessimistic_write' } });
      if (!user) throw new BadRequestException('계정을 찾을 수 없습니다.');
      // 계정 병합으로 WITHDRAWN 이 된 옛 계정은 탈퇴가 아니다(사람은 병합된 계정으로 계속 쓴다).
      const merged = Boolean(user.metadata?.mergedIntoUserId);
      const manualPending = user.status === UserStatus.WITHDRAWN && !user.withdrawnAt && !merged;
      if (user.status !== UserStatus.ACTIVE && !manualPending) {
        throw new BadRequestException('탈퇴할 수 없는 계정 상태입니다.');
      }
      if (!fromSweep) {
        const reason = await this.operatorReason(m, userId);
        if (reason) throw new BadRequestException(reason);
      }

      // 결제 기록이 플랫폼에 없어도 언제나 분리보관한다. 연동 서비스(bbforest 등)의 주문은
      // 플랫폼이 모르므로, 여기서 «거래 없음»으로 보고 파기하면 그 주문의 주문자를 확인할 수 없게 된다.
      keepsPaymentRecords = await this.hasPaymentRecords(m, userId);
      const retainUntil = new Date();
      retainUntil.setFullYear(retainUntil.getFullYear() + PAYMENT_RECORD_RETENTION_YEARS);
      await m.upsert(WithdrawnUserArchive, {
        userId,
        name: user.name || null,
        email: user.email || user.loginEmail || null,
        phone: user.phone || null,
        reason: keepsPaymentRecords ? 'payment_records' : 'service_records',
        retainUntil,
      }, ['userId']);

      cards = await m.find(PaymentMethod, {
        where: { userId, isActive: true }, select: ['id', 'provider', 'billingKey'],
      });
      if (cards.length) await m.update(PaymentMethod, { userId, isActive: true }, { isActive: false });

      await m.delete(RefreshToken, { userId });
      await m.delete(UserSocialAccount, { userId });
      await m.update(OauthGrant, { userId }, { status: GrantStatus.REVOKED });
      // 접근 허용은 탈퇴를 막지 않는다(관리자와 다르다). 명단에 «탈퇴한 회원»이 남지 않게 지운다.
      await m.delete(OauthClientAccess, { userId });
      await m.delete(ApiServiceGrant, { userId });

      stripeCustomerId = user.stripeCustomerId;
      await m.update(User, { id: userId }, {
        name: WITHDRAWN_NAME,
        nickname: null, email: null, loginEmail: null, phone: null, phoneVerified: false,
        ci: null, profileImageUrl: null, birthDate: null, gender: null,
        zipCode: null, address: null, detailAddress: null,
        addressCountry: null, addressCity: null, addressState: null,
        company: null, metadata: null,
        // 결제 기록이 있으면 Stripe Customer 가 그 기록의 주인이라 남긴다.
        stripeCustomerId: keepsPaymentRecords ? user.stripeCustomerId : null,
        status: UserStatus.WITHDRAWN,
        withdrawnAt: new Date(),
      } as any);
    });

    // PG 호출은 트랜잭션 밖에서. 실패해도 우리 쪽에서는 이미 못 쓰는 카드다.
    for (const card of cards) {
      if (card.provider === 'stripe') {
        await this.stripe.detachQuietly(card.billingKey);
      } else {
        try {
          await this.payments.deleteCard(card as PaymentMethod);
        } catch (err: any) {
          this.logger.warn(`[탈퇴] PayApp 빌링키 삭제 실패(무시) card=${card.id}: ${err?.message}`);
        }
      }
    }
    if (stripeCustomerId && !keepsPaymentRecords) await this.stripe.deleteCustomerQuietly(stripeCustomerId);
    this.logger.log(`[탈퇴] user=${userId} keepsPaymentRecords=${keepsPaymentRecords} cards=${cards.length}${fromSweep ? ' (수동 상태 변경 마무리)' : ''}`);
  }

  /** 손으로 WITHDRAWN 으로 바꾼 계정 마무리 + 보관 기한이 지난 분리보관 파기 */
  async sweep(): Promise<void> {
    try {
      const pending = await this.dataSource.manager.createQueryBuilder(User, 'user')
        .select('user.id', 'id')
        .where('user.status = :status', { status: UserStatus.WITHDRAWN })
        .andWhere('user.withdrawnAt IS NULL')
        // 병합된 옛 계정은 탈퇴 처리하지 않는다(위 complete 참고).
        .andWhere("(user.metadata IS NULL OR user.metadata ->> 'mergedIntoUserId' IS NULL)")
        .getRawMany<{ id: string }>();
      for (const { id } of pending) {
        try {
          await this.complete(id, true);
        } catch (err: any) {
          this.logger.error(`[탈퇴] 수동 탈퇴 마무리 실패 user=${id}: ${err?.message}`);
        }
      }
      const purged = await this.dataSource.manager.delete(WithdrawnUserArchive, { retainUntil: LessThan(new Date()) });
      if (purged.affected) this.logger.log(`[탈퇴] 보관 기한 지난 분리보관 ${purged.affected}건 파기`);
    } catch (err: any) {
      this.logger.error(`[탈퇴] 주기 점검 실패: ${err?.message}`);
    }
  }

  private async hasPaymentRecords(m: EntityManager, userId: string): Promise<boolean> {
    // 본인이 직접 낸 결제(userId)와 연동 서비스 고객으로 낸 결제(externalUserId) 둘 다 본다.
    return m.createQueryBuilder(PaymentTransaction, 'tx')
      .where('CAST(tx.userId AS text) = :userId OR tx.externalUserId = :userId', { userId: String(userId) })
      .getExists();
  }

  /** 판매자·서비스 운영 계정은 본인 탈퇴로 끊으면 남의 결제·연동이 함께 깨진다. */
  private async operatorReason(m: EntityManager, userId: string): Promise<string | null> {
    const user = await m.findOne(User, { where: { id: userId }, select: ['id', 'roles'] });
    const operator = (user?.roles ?? []).some((role) => role !== UserRole.USER)
      || await m.exists(PayappSeller, { where: { userId } })
      || await m.exists(ApiKey, { where: { userId } })
      || await m.exists(ServiceWebhook, { where: { userId } })
      || await m.exists(OauthClientAdmin, { where: { userId } });
    return operator
      ? '판매자·서비스 운영 권한이 있는 계정은 바로 탈퇴할 수 없습니다. 고객센터로 문의해 주세요.'
      : null;
  }
}
