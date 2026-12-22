import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LegalConsent } from './entities/legal-consent.entity.js';
import { MarketingConsent } from './entities/marketing-consent.entity.js';
import { LegalDocumentsService } from './legal-documents.service.js';

export const CONSENT_METHODS = ['signup', 'sso_connect'] as const;
export type ConsentMethod = (typeof CONSENT_METHODS)[number];

export const MARKETING_METHODS = ['sso_connect', 'settings'] as const;
export type MarketingMethod = (typeof MARKETING_METHODS)[number];

/** 플랫폼 자체의 서비스 id. 그 밖의 서비스 id 는 OAuth clientId 와 같다 */
export const PLATFORM_SERVICE = 'platform';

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
   * 화면에 보여 준 문서 판들을 기록한다. 같은 판을 다시 보내면 처음 기록을 그대로 둔다
   * (동의 시각은 처음 동의한 때다).
   */
  async record(
    params: {
      userId: string;
      documents: { service: string; id: string; version: string }[];
      method: ConsentMethod;
    } & RequestOrigin,
  ) {
    if (!params.documents.length) {
      throw new BadRequestException('동의할 문서가 없습니다.');
    }
    const rows = params.documents.map((doc) => ({
      userId: params.userId,
      service: doc.service,
      document: doc.id,
      version: doc.version,
      kind: this.documents.assertConsentable(doc.service, doc.id, doc.version),
      method: params.method,
      ip: params.ip ?? null,
      userAgent: params.userAgent?.slice(0, 500) ?? null,
    }));
    await this.consents
      .createQueryBuilder()
      .insert()
      .values(rows)
      .orIgnore()
      .execute();
  }

  /**
   * 그 서비스에 로그인하기 전에 받아야 하는 문서. 플랫폼 문서와 서비스 문서를 함께 본다.
   *
   * 문서마다 `requiredSince` 이후 판에 동의한 기록이 하나라도 있으면 끝난 것이다 —
   * 개정할 때마다 다시 묻지 않고, 불리한 개정으로 기준을 올렸을 때만 다시 뜬다.
   */
  async pendingForService(userId: string, service: string) {
    const services =
      service === PLATFORM_SERVICE ? [PLATFORM_SERVICE] : [PLATFORM_SERVICE, service];
    const required = services.flatMap((id) => this.documents.currentDocuments(id));
    if (!required.length) return [];
    const done = await this.consents.find({ where: { userId } });
    return required.filter(
      (doc) =>
        !done.some(
          (c) =>
            c.service === doc.service &&
            c.document === doc.document &&
            c.version >= doc.requiredSince,
        ),
    );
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

  /** 내 동의 내역: 문서 기록 + 서비스별 수신 동의 현재 상태 */
  async listForUser(userId: string) {
    const rows = await this.consents.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    const marketingRows = await this.marketing.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    const marketing: { service: string; agreed: boolean; updatedAt: Date }[] = [];
    for (const row of marketingRows) {
      if (marketing.some((m) => m.service === row.service)) continue; // 최신 줄만
      marketing.push({ service: row.service, agreed: row.agreed, updatedAt: row.createdAt });
    }
    return {
      consents: rows.map(({ service, document, version, kind, method, createdAt }) => ({
        service,
        document,
        version,
        kind,
        method,
        createdAt,
      })),
      marketing,
    };
  }
}
