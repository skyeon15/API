import {
  Controller,
  Get,
  Header,
  Headers,
  NotFoundException,
  Param,
  Put,
  Delete,
  Query,
  BadRequestException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { OauthClient } from './entities/oauth-client.entity.js';
import { OauthGrant, GrantStatus } from './entities/oauth-grant.entity.js';
import { OauthClientAdmin } from './entities/oauth-client-admin.entity.js';
import { OauthClientAccess } from './entities/oauth-client-access.entity.js';
import { UserStatus } from '../users/entities/user.entity.js';
import { authenticateServiceClient } from './service-client-auth.js';

function positiveInteger(value: string | undefined, fallback: number, max: number) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0
    ? Math.min(number, max)
    : fallback;
}

/** A service may read only its own linked accounts and consented contact fields. */
@ApiExcludeController()
@Controller('sso/members')
export class SsoMembersController {
  constructor(
    @InjectRepository(OauthClient)
    private readonly clients: Repository<OauthClient>,
    @InjectRepository(OauthGrant)
    private readonly grants: Repository<OauthGrant>,
    @InjectRepository(OauthClientAdmin)
    private readonly clientAdmins: Repository<OauthClientAdmin>,
    @InjectRepository(OauthClientAccess)
    private readonly clientAccess: Repository<OauthClientAccess>,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(
    @Headers('authorization') authorization: string | undefined,
    @Query('page') requestedPage?: string,
    @Query('perPage') requestedPerPage?: string,
    @Query('q') requestedQuery?: string,
  ) {
    const client = await this.authenticate(authorization);
    const perPage = positiveInteger(requestedPerPage, 30, 100);
    const q = typeof requestedQuery === 'string' ? requestedQuery.trim().slice(0, 60) : '';
    const query = this.memberQuery(client.clientId);

    // Search must respect consent too, so counts cannot reveal withheld fields.
    if (q) {
      const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
      const phoneDigits = q.replace(/[^0-9]/g, '');
      const phonePattern = /^[+\d\s().-]+$/.test(q) && phoneDigits.length > 0
        ? `%${phoneDigits}%` : pattern;
      query.andWhere(`(
        (:profileScope = ANY(string_to_array(grant.grantedScopes, ',')) AND user.name ILIKE :pattern)
        OR (:emailScope = ANY(string_to_array(grant.grantedScopes, ',')) AND user.email ILIKE :pattern)
        OR (:phoneScope = ANY(string_to_array(grant.grantedScopes, ',')) AND
          (user.phone ILIKE :pattern OR regexp_replace(user.phone, '[^0-9]', '', 'g') LIKE :phonePattern))
      )`, { pattern, phonePattern, profileScope: 'profile', emailScope: 'email', phoneScope: 'phone' });
    }

    const total = await query.getCount();
    const page = Math.min(
      positiveInteger(requestedPage, 1, 1_000_000),
      Math.max(1, Math.ceil(total / perPage)),
    );
    const rows = await query.select(MEMBER_COLUMNS)
      .orderBy('grant.createdAt', 'DESC')
      .addOrderBy('user.id', 'ASC')
      .offset((page - 1) * perPage)
      .limit(perPage)
      .getRawMany<MemberRow>();
    // 서비스의 회원 관리 화면이 한 번에 그릴 수 있게 권한 표시를 함께 준다.
    const userIds = rows.map((row) => row.id);
    const where = { clientId: client.clientId, userId: In(userIds) };
    const [adminRows, accessRows] = userIds.length ? await Promise.all([
      this.clientAdmins.find({ where, select: ['userId'] }),
      this.clientAccess.find({ where, select: ['userId'] }),
    ]) : [[], []];
    const admins = new Set(adminRows.map((row) => row.userId));
    const allowed = new Set(accessRows.map((row) => row.userId));
    return {
      items: rows.map((row) => ({
        ...scopedMember(row),
        isServiceAdmin: admins.has(row.id),
        hasServiceAccess: admins.has(row.id) || allowed.has(row.id),
      })),
      total, page, perPage,
    };
  }

  /**
   * 이 서비스를 쓴 적이 있는 탈퇴 회원. 서비스는 받아 간 id 로 자기 쪽 개인정보를 정리한다.
   * 웹훅이 아니라 «가져가기»인 이유: 서비스가 죽어 있던 동안의 탈퇴도 놓치지 않는다.
   * 커서는 마지막 항목의 `cursor` 를 그대로 `after` 에 넘긴다(같은 시각의 탈퇴도 빠지지 않게 id 를 함께 쓴다).
   */
  @Get('withdrawn')
  @Header('Cache-Control', 'private, no-store')
  async withdrawn(
    @Headers('authorization') authorization: string | undefined,
    @Query('after') after?: string,
    @Query('limit') requestedLimit?: string,
  ) {
    const client = await this.authenticate(authorization);
    const limit = positiveInteger(requestedLimit, 100, 500);
    const query = this.grants.createQueryBuilder('grant')
      .innerJoin('grant.user', 'user')
      .select(['user.id AS "id"', 'user.withdrawnAt AS "withdrawnAt"'])
      .where('grant.clientId = :clientId', { clientId: client.clientId })
      .andWhere('user.status = :status', { status: UserStatus.WITHDRAWN })
      .andWhere('user.withdrawnAt IS NOT NULL');
    if (after) {
      const [at, id] = after.split('_');
      const afterAt = new Date(at);
      if (Number.isNaN(afterAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(id ?? '')) {
        throw new BadRequestException('after 형식이 올바르지 않습니다.');
      }
      query.andWhere("(date_trunc('milliseconds', user.withdrawnAt), user.id) > (:afterAt, :afterId)", { afterAt, afterId: id });
    }
    const rows = await query.orderBy('user.withdrawnAt', 'ASC').addOrderBy('user.id', 'ASC')
      .limit(limit).getRawMany<{ id: string; withdrawnAt: Date }>();
    return {
      items: rows.map((row) => {
        const withdrawnAt = new Date(row.withdrawnAt).toISOString();
        return { id: row.id, withdrawnAt, cursor: `${withdrawnAt}_${row.id}` };
      }),
    };
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  async detail(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await this.authenticate(authorization);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }
    const rows = await this.memberQuery(client.clientId)
      .andWhere('user.id = :userId', { userId: id })
      .select([...MEMBER_COLUMNS,
        'user.nickname AS "nickname"', 'user.birthDate AS "birthDate"',
        'user.phoneVerified AS "phoneVerified"', 'user.address AS "address"',
        'user.detailAddress AS "detailAddress"', 'user.zipCode AS "zipCode"',
        'user.addressCountry AS "addressCountry"', 'user.addressCity AS "addressCity"',
        'user.addressState AS "addressState"',
      ]).limit(1).getRawMany<MemberRow & {
        nickname: string | null; birthDate: string | null; phoneVerified: boolean;
        address: string | null; detailAddress: string | null; zipCode: string | null;
        addressCountry: string | null; addressCity: string | null; addressState: string | null;
      }>();
    const row = rows[0];
    if (!row) throw new NotFoundException('회원을 찾을 수 없습니다.');
    const consent = new Set(row.scopes.split(','));
    const isServiceAdmin = await this.clientAdmins.existsBy({ clientId: client.clientId, userId: id });
    return {
      ...scopedMember(row),
      isServiceAdmin,
      hasServiceAccess: isServiceAdmin
        || await this.clientAccess.existsBy({ clientId: client.clientId, userId: id }),
      nickname: consent.has('profile') ? row.nickname : null,
      birthDate: consent.has('profile') ? row.birthDate : null,
      phoneVerified: consent.has('phone') ? row.phoneVerified : null,
      address: consent.has('address') ? {
        line1: row.address, line2: row.detailAddress, zipcode: row.zipCode,
        country: row.addressCountry, city: row.addressCity, state: row.addressState,
      } : null,
    };
  }

  /** A service may change only its own linked member's service-admin role. */
  @Put(':id/admin')
  @Header('Cache-Control', 'private, no-store')
  async grantAdmin(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await this.authenticate(authorization);
    await this.requireLinkedMember(client.clientId, id);
    await this.clientAdmins.createQueryBuilder().insert()
      .values({ clientId: client.clientId, userId: id }).orIgnore().execute();
    return { isServiceAdmin: true };
  }

  @Delete(':id/admin')
  @Header('Cache-Control', 'private, no-store')
  async revokeAdmin(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await this.authenticate(authorization);
    await this.requireLinkedMember(client.clientId, id);
    await this.clientAdmins.delete({ clientId: client.clientId, userId: id });
    return { isServiceAdmin: false };
  }

  /**
   * A service may change only its own linked member's access grant.
   * `hasServiceAccess` is the effective value (admin OR granted), same as userinfo:
   * revoking the grant of a service admin still answers true.
   */
  @Put(':id/access')
  @Header('Cache-Control', 'private, no-store')
  async grantAccess(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await this.authenticate(authorization);
    await this.requireLinkedMember(client.clientId, id);
    await this.clientAccess.createQueryBuilder().insert()
      .values({ clientId: client.clientId, userId: id }).orIgnore().execute();
    return { hasServiceAccess: true };
  }

  @Delete(':id/access')
  @Header('Cache-Control', 'private, no-store')
  async revokeAccess(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await this.authenticate(authorization);
    await this.requireLinkedMember(client.clientId, id);
    await this.clientAccess.delete({ clientId: client.clientId, userId: id });
    return {
      hasServiceAccess: await this.clientAdmins.existsBy({ clientId: client.clientId, userId: id }),
    };
  }

  private async requireLinkedMember(clientId: string, id: string): Promise<void> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
      await this.memberQuery(clientId).andWhere('user.id = :userId', { userId: id }).getCount() === 0) {
      throw new NotFoundException('회원을 찾을 수 없습니다.');
    }
  }

  private memberQuery(clientId: string) {
    return this.grants.createQueryBuilder('grant')
      .innerJoin('grant.user', 'user')
      .where('grant.clientId = :clientId', { clientId })
      .andWhere('grant.status = :grantStatus', { grantStatus: GrantStatus.ACTIVE });
  }

  private authenticate(authorization: string | undefined) {
    // Server credentials also support a service's separate administrator login.
    return authenticateServiceClient(this.clients, authorization);
  }
}

const MEMBER_COLUMNS = [
  'user.id AS "id"', 'user.name AS "name"', 'user.email AS "email"',
  'user.phone AS "phone"', 'user.status AS "status"',
  // These legacy columns are timestamp without time zone but contain UTC values.
  // Decode them as UTC before pg parses them in a server running in Asia/Seoul.
  `user.createdAt AT TIME ZONE 'UTC' AS "createdAt"`,
  `grant.createdAt AT TIME ZONE 'UTC' AS "firstLoginAt"`,
  'grant.grantedScopes AS "scopes"',
];
type MemberRow = {
  id: string; name: string | null; email: string | null; phone: string | null;
  status: string; createdAt: Date; firstLoginAt: Date; scopes: string;
};
function scopedMember(row: MemberRow) {
  const consent = new Set(row.scopes.split(','));
  return {
    id: row.id, status: row.status, createdAt: row.createdAt, firstLoginAt: row.firstLoginAt,
    name: consent.has('profile') ? row.name : null,
    email: consent.has('email') ? row.email : null,
    phone: consent.has('phone') ? row.phone : null,
  };
}
