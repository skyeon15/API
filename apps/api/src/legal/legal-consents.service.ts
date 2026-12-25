import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LegalConsent } from './entities/legal-consent.entity.js';
import { MarketingConsent } from './entities/marketing-consent.entity.js';
import { LegalDocumentsService } from './legal-documents.service.js';

export const CONSENT_METHODS = ['login', 'signup', 'sso_connect'] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];

export const MARKETING_METHODS = ['sso_connect', 'settings'] as const;
export type MarketingMethod = (typeof MARKETING_METHODS)[number];

interface RequestOrigin {
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class LegalConsentsService {
  constructor(
    @InjectRepository(LegalConsent)
    private readonly consents: Repository<LegalConsent>,
    @InjectRepository(MarketingConsent)
    private readonly marketing: Repository<MarketingConsent>,
    private readonly documents: LegalDocumentsService,
  ) {}

  /**
   * 화면에 보여 준 약관·방침의 현행판을 적는다. 같은 판을 다시 보내면 처음 기록을 그대로 둔다
   * (동의 시각은 처음 동의한 때다). 판이 바뀌면 다음에 누를 때 한 줄이 더 생긴다.
   */
  async record(
    params: {
      userId: string;
      documents: { service: string; document: string }[];
      method: ConsentMethod;
    } & RequestOrigin,
  ) {
    const refs = new Map(
      params.documents
        .map((doc) => this.documents.currentRef(doc.service, doc.document))
        .map((ref) => [`${ref.service}/${ref.document}`, ref]),
    );
    await this.consents
      .createQueryBuilder()
      .insert()
      .values(
        [...refs.values()].map((ref) => ({
          ...ref,
          userId: params.userId,
          method: params.method,
          ip: params.ip ?? null,
          userAgent: params.userAgent?.slice(0, 500) ?? null,
        })),
      )
      .orIgnore()
      .execute();
  }

  /** 수신 동의 여부를 한 줄 더 쌓는다. 직전 상태와 같으면 쌓지 않는다 */
  async setMarketing(
    params: {
      userId: string;
      service: string;
      agreed: boolean;
      method: MarketingMethod;
    } & RequestOrigin,
  ) {
    if (!this.documents.marketingOf(params.service)) {
      throw new BadRequestException('마케팅 수신 동의를 받지 않는 서비스입니다.');
    }
    const current = await this.marketingState(params.userId, params.service);
    if (current && current.agreed === params.agreed) return current;
    const row = await this.marketing.save(
      this.marketing.create({
        userId: params.userId,
        service: params.service,
        agreed: params.agreed,
        method: params.method,
        ip: params.ip ?? null,
        userAgent: params.userAgent?.slice(0, 500) ?? null,
      }),
    );
    return { agreed: row.agreed, updatedAt: row.createdAt };
  }

  /**
   * 그 서비스에 로그인하기 전에 물어야 하는 수신 동의. 받지 않는 서비스거나 이미 답했으면(거절 포함) null.
   * 처음 한 번만 묻는다.
   */
  async marketingPromptFor(userId: string, service: string) {
    const prompt = this.documents.marketingOf(service);
    if (!prompt) return null;
    return (await this.marketingState(userId, service)) ? null : prompt;
  }

  /** 현재 수신 동의 상태. 한 번도 묻지 않았으면 null */
  async marketingState(userId: string, service: string) {
    const latest = await this.marketing.findOne({
      where: { userId, service },
      order: { createdAt: 'DESC' },
    });
    return latest ? { agreed: latest.agreed, updatedAt: latest.createdAt } : null;
  }

  /**
   * 그 서비스에 지금 수신 동의한 회원들(회원마다 가장 최근 줄이 동의인 경우).
   * 탈퇴·차단 회원은 뺀다 — 탈퇴는 수신 동의의 철회이기도 하다.
   */
  async marketingAgreedMembers(service: string) {
    const rows: { userId: string; updatedAt: Date }[] = await this.marketing.query(
      `SELECT latest."userId", latest."createdAt" AS "updatedAt"
         FROM (
           SELECT DISTINCT ON (m."userId") m."userId", m."agreed", m."createdAt"
             FROM "marketing_consents" m
            WHERE m."service" = $1
            ORDER BY m."userId", m."createdAt" DESC
         ) latest
         JOIN "users" u ON u."id" = latest."userId"
        WHERE latest."agreed" = true AND u."status" = 'ACTIVE'
        ORDER BY latest."createdAt"`,
      [service],
    );
    return rows;
  }

  /** 내 서비스별 수신 동의 현재 상태 */
  async listForUser(userId: string) {
    const marketingRows = await this.marketing.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    const marketing: { service: string; agreed: boolean; updatedAt: Date }[] = [];
    for (const row of marketingRows) {
      if (marketing.some((m) => m.service === row.service)) continue; // 최신 줄만
      marketing.push({ service: row.service, agreed: row.agreed, updatedAt: row.createdAt });
    }
    return { marketing };
  }
}
