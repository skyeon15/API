import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
  Inject,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository, MoreThan } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'crypto';
import { Redis } from 'ioredis';
import axios from 'axios';
import * as qs from 'querystring';
import { User, UserRole, UserStatus } from '../users/entities/user.entity.js';
import { RefreshToken } from './entities/refresh-token.entity.js';
import {
  UserSocialAccount,
  SocialProvider,
} from './entities/user-social-account.entity.js';
import { OauthClient } from './entities/oauth-client.entity.js';
import { OauthGrant, GrantStatus } from './entities/oauth-grant.entity.js';
import { OauthClientAdmin } from './entities/oauth-client-admin.entity.js';
import { OauthClientAccess } from './entities/oauth-client-access.entity.js';
import { verifyClientCredentials } from './service-client-auth.js';
import { IdTokenKeyService, oidcIssuer } from './id-token-key.service.js';
import { parseKoreanMobile, parsePhone } from '../common/utils/phone.util.js';
import {
  SSO_TOKEN_TYPE,
  type AccessTokenPayload,
} from '../common/utils/session-token.util.js';

// PATCH /auth/me 로 본인이 직접 수정할 수 있는 필드.
// ci·roles·status·metadata 등 권한/식별 관련 필드는 제외하고, phone은 별도 규칙으로 처리한다.
const SELF_EDITABLE_PROFILE_FIELDS = [
  'name',
  'nickname',
  'profileImageUrl',
  'email',
  'birthDate',
  'gender',
  'zipCode',
  'address',
  'detailAddress',
  'addressCountry',
  'addressCity',
  'addressState',
  'company',
] as const satisfies readonly (keyof User)[];

/** 소셜 가입이 기존 회원과 겹쳐 거절됐다는 표시(응답의 `code`). */
export const ACCOUNT_EXISTS = 'ACCOUNT_EXISTS';

/** 새 번호를 문자로 확인해야 바꿀 수 있다는 표시(응답의 `code`). 웹이 이 값을 보고 확인 창을 띄운다. */
const PHONE_VERIFICATION_REQUIRED = 'PHONE_VERIFICATION_REQUIRED';

// 햅삐플랜에서 옮겨 온 회원의 번호는 그쪽에서 쓰던 연락처라 문자 로그인 대상으로 인정한다.
const PHONE_IMPORT_SOURCE = 'hapbbi';

const PHONE_CHANGED_METADATA =
  `jsonb_set(COALESCE(metadata, '{}'::jsonb), '{phoneChangedAt}', to_jsonb(now()))`;

/**
 * 문자 로그인으로 들어올 수 있는 번호인지. 본인이 직접 입력한 미확인 번호는 아니다 —
 * 남의 번호를 잘못 적은 계정에 그 번호 주인이 들어가게 된다.
 * 이관이 «만든» 회원(action = 'create')만 번호까지 옮겨 왔다. 기존 회원에 이은 표식(linked·match)은
 * 번호를 건드리지 않으므로 근거가 되지 않는다. 이관 뒤 번호를 바꾸면 phoneChangedAt 이 남는다.
 */
function isPhoneTrusted(user: User): boolean {
  if (user.phoneVerified) return true;
  const marks = user.metadata?.memberImports;
  return !user.metadata?.phoneChangedAt && Array.isArray(marks) && marks.some(
    (mark) => mark?.source === PHONE_IMPORT_SOURCE && mark?.action === 'create',
  );
}

/** 관리자·접근 허용 명단은 칸이 같아(clientId·userId·createdAt) 같은 함수로 다룬다. */
type ClientUserRepo = Repository<OauthClientAdmin | OauthClientAccess>;

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(RefreshToken)
    private readonly refreshTokenRepo: Repository<RefreshToken>,
    @InjectRepository(UserSocialAccount)
    private readonly socialAccountRepo: Repository<UserSocialAccount>,
    @InjectRepository(OauthClient)
    private readonly oauthClientRepo: Repository<OauthClient>,
    @InjectRepository(OauthGrant)
    private readonly oauthGrantRepo: Repository<OauthGrant>,
    @InjectRepository(OauthClientAdmin)
    private readonly clientAdminRepo: Repository<OauthClientAdmin>,
    private readonly jwtService: JwtService,
    @Inject('REDIS_CLIENT')
    private readonly redis: Redis,
    private readonly idTokenKeys: IdTokenKeyService,
    @InjectRepository(OauthClientAccess)
    private readonly clientAccessRepo: Repository<OauthClientAccess>,
  ) {}

  // --- OIDC Core Methods ---

  async authorize(params: {
    clientId: string;
    redirectUri: string;
    scope: string;
    userId: string;
    nonce?: string;
  }) {
    const client = await this.oauthClientRepo.findOneBy({
      clientId: params.clientId,
    });
    if (!client)
      throw new BadRequestException('유효하지 않은 클라이언트입니다.');

    if (!client.redirectUris.includes(params.redirectUri)) {
      throw new BadRequestException('허용되지 않은 리다이렉트 주소입니다.');
    }

    // 세션 쿠키(15분)가 남아 있어도 탈퇴·차단 뒤에는 연동 서비스에 코드를 내주지 않는다.
    this.assertActive(await this.getUserById(params.userId));
    await this.assertClientAccess(client, params.userId);

    const code = randomBytes(20).toString('hex');
    const codeData = JSON.stringify({
      userId: params.userId,
      clientId: params.clientId,
      scope: params.scope,
      redirectUri: params.redirectUri,
      // OIDC Core 3.1.2.1: 인가 요청에 nonce 가 있으면 id_token 에 그대로 실어야 한다
      nonce: params.nonce || undefined,
    });

    await this.redis.set(`auth_code:${code}`, codeData, 'EX', 300); // 5분 만료

    return code;
  }

  async exchangeCode(
    code: string,
    clientId: string,
    clientSecret: string,
    redirectUri: string,
  ) {
    const client = await verifyClientCredentials(
      this.oauthClientRepo,
      clientId,
      clientSecret,
    );
    if (!client)
      throw new UnauthorizedException('클라이언트 인증에 실패했습니다.');

    if (typeof code !== 'string' || !code)
      throw new BadRequestException('만료되었거나 유효하지 않은 코드입니다.');

    const codeDataStr = await this.redis.get(`auth_code:${code}`);
    if (!codeDataStr)
      throw new BadRequestException('만료되었거나 유효하지 않은 코드입니다.');

    const codeData = JSON.parse(codeDataStr);
    if (codeData.clientId !== clientId) {
      throw new BadRequestException('발급된 클라이언트와 일치하지 않습니다.');
    }
    // RFC 6749 4.1.3: 인가 요청에 쓴 redirect_uri와 일치해야 code 탈취를 막을 수 있다
    if (codeData.redirectUri !== redirectUri) {
      throw new BadRequestException('리다이렉트 주소가 일치하지 않습니다.');
    }

    await this.redis.del(`auth_code:${code}`);

    const user = await this.getUserById(codeData.userId);
    this.assertActive(user);
    // 코드를 받은 뒤 5분 사이에 권한이 빠졌을 수 있다
    await this.assertClientAccess(client, user.id);
    // 연동 서비스에 나가는 토큰은 세션 토큰과 구분돼야 한다 — 표식이 없으면 이 토큰을
    // 쿠키에 실어 본인 전용 API 를 호출할 수 있다(scope 우회).
    const accessToken = this.issueAccessToken(user.id, {
      clientId,
      scope: codeData.scope,
    });
    const refreshToken = await this.issueRefreshToken(user.id, clientId);
    const idToken = this.issueIdToken(
      user,
      clientId,
      codeData.scope,
      codeData.nonce,
    );

    // 기록 및 연결 업데이트
    await this.updateGrant(user.id, clientId, codeData.scope);

    return { accessToken, refreshToken, idToken };
  }

  private issueIdToken(
    user: User,
    clientId: string,
    scope: string,
    nonce?: string,
  ): string {
    const payload: any = {
      iss: oidcIssuer(),
      sub: user.id,
      aud: clientId,
      ...(nonce ? { nonce } : {}),
      // 🔴 iat·exp 를 여기서 넣지 않는다. JwtModule 이 signOptions.expiresIn 을 붙이는데
      //    payload 에 exp 가 이미 있으면 jsonwebtoken 이 던진다
      //    (Bad "options.expiresIn" option the payload already has an "exp" property).
      //    그래서 /auth/token 이 늘 500 이었다 — 아래 sign 옵션으로 수명을 준다.
    };

    Object.assign(payload, this.buildScopedClaims(user, scope));

    // id_token 은 1시간. issueAccessToken(15분)과 따로 정한다.
    // 서명은 공개키 방식(RS256) — 연동 서비스가 `/auth/jwks` 의 공개키로 검증한다.
    return this.idTokenKeys.sign(payload, '1h');
  }

  /**
   * scope 로 허용된 클레임만 고른다.
   *
   * id_token 과 userinfo 가 같은 규칙을 쓰게 하려고 한곳에 모았다 — 예전엔 userinfo 가
   * scope 를 무시하고 늘 name/nickname/email/picture 를 줬고(동의 안 받은 이메일까지 나갔다),
   * 반대로 phone·address 는 동의를 받아도 id_token 에만 있어 userinfo 로는 못 가져갔다.
   */
  private buildScopedClaims(user: User, scope: string): Record<string, any> {
    const scopes = scope.split(' ').filter(Boolean);
    const claims: Record<string, any> = {};

    if (scopes.includes('profile')) {
      claims.name = user.name;
      claims.nickname = user.nickname;
      claims.picture = user.profileImageUrl;
      claims.birthdate = user.birthDate;
    }
    if (scopes.includes('email')) claims.email = user.email;
    if (scopes.includes('phone')) claims.phone_number = user.phone;
    if (scopes.includes('address')) {
      claims.address = {
        // 🔴 빈 값을 그대로 이어 붙이면 «null null» 이나 앞뒤 공백이 남는다
        formatted: [
          user.address,
          user.detailAddress,
          user.addressCity,
          user.addressState,
        ]
          .filter(Boolean)
          .join(' '),
        street_address: user.address || undefined,
        // OIDC 표준 주소에는 «상세 주소» 자리가 없다. 한국 주소는 동·호수가 따로 다뤄지고
        // 연동 서비스가 배송지 칸을 둘로 나눠 두므로 확장 키로 함께 싣는다.
        detail: user.detailAddress || undefined,
        locality: user.addressCity || undefined,
        region: user.addressState || undefined,
        postal_code: user.zipCode || undefined,
        country: user.addressCountry || undefined,
      };
    }
    return claims;
  }

  /**
   * SSO userinfo. 토큰에 실린 scope 만큼만 내려주고, 그 서비스의 관리자인지도 함께 알려준다.
   * `hasServiceAccess` 는 «관리자이거나 접근 허용 목록에 있음» 하나로만 정한다 —
   * 클라이언트의 `requireApproval` 이 꺼져 있다고 true 가 되지 않는다(기본 닫힘).
   */
  async getUserinfo(payload: AccessTokenPayload) {
    const user = await this.getUserById(payload.sub);
    // 표식 없는 예전 토큰(배포 직전 발급분)은 scope 를 모른다 — 종전 동작으로 둔다.
    const scope = payload.scope ?? 'profile email';
    const isServiceAdmin = payload.aud
      ? await this.isClientAdmin(payload.aud, user.id)
      : false;

    return {
      sub: user.id,
      ...this.buildScopedClaims(user, scope),
      isServiceAdmin,
      hasServiceAccess:
        isServiceAdmin ||
        (payload.aud
          ? await this.hasClientAccess(payload.aud, user.id)
          : false),
    };
  }

  /**
   * 통과 요건이 걸린 클라이언트면 요건을 채운 회원만 지나간다.
   *
   * `oauth_clients.requiredAccessOf` 에 서비스(clientId)가 적혀 있으면 **그 서비스에 접근 허용된
   * 사람**(관리자 `oauth_client_admins` 이거나 접근 허용 목록 `oauth_client_access` 에 있음 —
   * userinfo 의 `hasServiceAccess` 와 같은 기준)만 이 클라이언트로 로그인할 수 있다.
   * 자체 권한 화면이 없는 기성 도구(Cloudflare Access 뒤의 사내 도구 등)에 쓴다 —
   * 그런 도구는 userinfo 의 `hasServiceAccess` 를 보고 스스로 막지 못한다.
   * 자기 clientId 를 적으면 그 클라이언트의 접근 허용 목록이 곧 출입 명단이 된다.
   */
  private async assertClientAccess(client: OauthClient, userId: string) {
    if (!client.requiredAccessOf) return;
    const service = client.requiredAccessOf;
    const allowed =
      (await this.isClientAdmin(service, userId)) ||
      (await this.hasClientAccess(service, userId));
    if (!allowed) {
      throw new ForbiddenException('이 서비스를 이용할 권한이 없습니다.');
    }
  }

  // --- 서비스(SSO 클라이언트)별 관리자 ---

  /** 그 서비스의 관리자인지. 플랫폼 전체 ADMIN 과는 별개다. */
  async isClientAdmin(clientId: string, userId: string): Promise<boolean> {
    return (await this.clientAdminRepo.countBy({ clientId, userId })) > 0;
  }

  async listClientAdmins(clientId: string) {
    return this.listClientUsers(this.clientAdminRepo, clientId);
  }

  async addClientAdmin(
    clientId: string,
    target: { userId?: string; email?: string },
  ) {
    return this.addClientUser(this.clientAdminRepo, clientId, target);
  }

  async removeClientAdmin(clientId: string, userId: string) {
    return this.removeClientUser(this.clientAdminRepo, clientId, userId);
  }

  // --- 서비스(SSO 클라이언트)별 접근 허용 ---
  // 관리자와 같은 모양의 명단이라 아래 공용 함수를 함께 쓴다.

  /** 접근 허용 목록에 있는지. 관리자 여부는 따로 본다(`hasServiceAccess` = 둘 중 하나). */
  async hasClientAccess(clientId: string, userId: string): Promise<boolean> {
    return (await this.clientAccessRepo.countBy({ clientId, userId })) > 0;
  }

  async listClientAccess(clientId: string) {
    return this.listClientUsers(this.clientAccessRepo, clientId);
  }

  async addClientAccess(
    clientId: string,
    target: { userId?: string; email?: string },
  ) {
    return this.addClientUser(this.clientAccessRepo, clientId, target);
  }

  async removeClientAccess(clientId: string, userId: string) {
    return this.removeClientUser(this.clientAccessRepo, clientId, userId);
  }

  private async listClientUsers(repo: ClientUserRepo, clientId: string) {
    const rows = await repo.find({
      where: { clientId },
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });
    // 관리자 목록에 남의 ci·metadata 까지 실어 보내지 않는다.
    return rows.map((row) => ({
      userId: row.userId,
      name: row.user?.name ?? null,
      nickname: row.user?.nickname ?? null,
      email: row.user?.email ?? null,
      createdAt: row.createdAt,
    }));
  }

  /** 사용자 id 또는 이메일로 지정한다(콘솔에서 uuid 를 외우게 하지 않는다). */
  private async addClientUser(
    repo: ClientUserRepo,
    clientId: string,
    target: { userId?: string; email?: string },
  ) {
    const user = target.userId
      ? await this.userRepo.findOneBy({ id: target.userId })
      : target.email
        ? await this.userRepo.findOneBy({ email: target.email })
        : null;
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    const existing = await repo.findOneBy({
      clientId,
      userId: user.id,
    });
    if (existing) return this.listClientUsers(repo, clientId);

    await repo.save(repo.create({ clientId, userId: user.id }));
    return this.listClientUsers(repo, clientId);
  }

  private async removeClientUser(
    repo: ClientUserRepo,
    clientId: string,
    userId: string,
  ) {
    await repo.delete({ clientId, userId });
    return this.listClientUsers(repo, clientId);
  }

  private async updateGrant(userId: string, clientId: string, scope: string) {
    let grant = await this.oauthGrantRepo.findOneBy({ userId, clientId });
    const grantedScopes = scope.split(' ');

    if (!grant) {
      grant = this.oauthGrantRepo.create({ userId, clientId, grantedScopes });
    } else {
      grant.grantedScopes = Array.from(
        new Set([...grant.grantedScopes, ...grantedScopes]),
      );
    }
    await grant.save();
  }

  // --- Identity Federation Methods ---

  async findOrCreateSocialUser(
    provider: SocialProvider,
    providerUserId: string,
    profile: any,
  ): Promise<User> {
    console.log(
      `[AUTH] findOrCreateSocialUser: provider=${provider}, providerUserId=${providerUserId}`,
    );
    let socialAccount: UserSocialAccount | null = null;
    try {
      socialAccount = await this.socialAccountRepo.findOne({
        where: { provider, providerUserId },
        relations: ['user'],
      });
    } catch (error) {
      console.error(`[AUTH] Failed to find social account: ${error.message}`);
      throw error;
    }

    const rawData = profile.raw || profile;

    // 로그인 대상은 인증된 소셜 계정으로만 결정한다. 기존 연결은 계속 사용할 수 있다.
    if (socialAccount) {
      // 유저 정보 보강 (기존 유저 정보가 누락된 경우 소셜 정보로 채워줌)
      const user = socialAccount.user;
      // 🔴 소셜 로그인은 상태를 안 봐서 탈퇴(WITHDRAWN)·차단 계정이 그대로 다시 들어왔다(2026-12-10).
      this.assertActive(user);
      let updated = false;
      if (!user.name && profile.name) {
        user.name = profile.name;
        updated = true;
      }
      if (!user.nickname && profile.nickname) {
        user.nickname = profile.nickname;
        updated = true;
      }
      if (!user.phone && profile.phone) {
        // 카카오·네이버가 주는 번호는 그쪽에서 본인확인이 끝난 번호다.
        user.phone = profile.phone;
        user.phoneVerified = true;
        updated = true;
      }
      if (!user.gender && profile.gender) {
        user.gender = profile.gender;
        updated = true;
      }
      if (!user.birthDate && profile.birthDate) {
        user.birthDate = profile.birthDate;
        updated = true;
      }
      if (updated) await user.save();

      socialAccount.rawProfile = rawData;
      socialAccount.syncedAt = new Date();
      await socialAccount.save();
      return user;
    }

    // 처음 인증한 소셜 계정은 새 사용자로 가입한다. 세션·이메일·CI·전화로 자동 연결하지 않는다.
    // 같은 이메일·CI·전화번호를 쓰는 회원이 있으면 새로 만들지 않고 기존 로그인 수단을 안내한다.
    // 전화는 직접 입력한(미확인) 번호여도 막는다(2026-12-24 결정) — 소셜마다 계정이 따로 생기던 것을 막는다.
    const existingIdentity: { ci?: string; email?: string; phone?: string }[] = [];
    if (profile.ci) existingIdentity.push({ ci: profile.ci });
    if (profile.email) existingIdentity.push({ email: profile.email });
    if (profile.phone) existingIdentity.push({ phone: profile.phone });
    const existing = existingIdentity.length > 0
      ? await this.userRepo.findOneBy(existingIdentity)
      : null;
    if (existing) {
      // code·methods 는 로그인 화면이 어느 수단으로 들어가면 되는지 알려 주는 데 쓴다.
      throw new BadRequestException({
        statusCode: 400,
        message: '이미 가입된 정보입니다. 기존 로그인 수단을 사용해주세요.',
        code: ACCOUNT_EXISTS,
        methods: await this.loginMethodsOf(existing),
      });
    }

    const user = await this.userRepo.save(
      this.userRepo.create({
        // 실명이 없으면 빈 값으로 두어 가입 정보 입력 화면에서 받는다.
        name: profile.name || '',
        nickname: profile.nickname || null,
        email: profile.email,
        ci: profile.ci,
        phone: profile.phone,
        phoneVerified: Boolean(profile.phone),
        gender: profile.gender,
        birthDate: profile.birthDate,
        profileImageUrl: profile.profileImageUrl,
      }),
    );

    await this.socialAccountRepo.save(
      this.socialAccountRepo.create({
        userId: user.id,
        provider,
        providerUserId,
        rawProfile: rawData,
        syncedAt: new Date(),
      }),
    );

    return user;
  }

  /** 이 회원이 로그인할 수 있는 수단. 문자는 다른 수단이 없을 때만 알려 준다. */
  private async loginMethodsOf(user: User): Promise<string[]> {
    const accounts = await this.socialAccountRepo.find({ where: { userId: user.id } });
    const methods: string[] = accounts.map((account) => account.provider);
    if (user.loginEmail) methods.push('email');
    if (!methods.length && user.phone && isPhoneTrusted(user)) methods.push('sms');
    return methods;
  }

  /**
   * 연동 서비스가 앱에서 받은 소셜 토큰으로 회원을 찾거나 만든다(토큰 교환 로그인).
   *
   * 앱-앱 로그인(카카오톡·네이버 앱 전환, 구글 계정 선택, 애플 시트)은 네이티브 SDK 가 앱 안에서
   * 끝내므로 `/auth/authorize` 리다이렉트를 탈 수 없다. 서비스 서버가 그 토큰을 넘기면
   * 플랫폼이 제공자에 확인한 프로필(`profile`)로 같은 회원 규칙(`findOrCreateSocialUser`)을 적용한다.
   *
   * 🔴 동의 화면을 띄울 자리가 없다 — 동의를 생략하도록 등록된(autoGrant) 내부 서비스만 쓸 수 있다.
   */
  async loginWithSocialProfile(
    client: OauthClient,
    provider: SocialProvider,
    profile: { providerUserId: string } & Record<string, any>,
  ) {
    this.assertAutoGrant(client);
    const user = await this.findOrCreateSocialUser(
      provider,
      profile.providerUserId,
      profile,
    );
    return this.grantMemberProfile(client, user);
  }

  /** 서비스 연결(동의)을 기록하고 동의 범위의 프로필을 돌려준다. */
  private async grantMemberProfile(client: OauthClient, user: User) {
    const scope = client.allowedScopes.join(' ');
    await this.updateGrant(user.id, client.clientId, scope);
    return { sub: user.id, ...this.buildScopedClaims(user, scope) };
  }

  /**
   * 소셜 계정으로 이 서비스의 회원 번호를 찾기만 한다(아무것도 쓰지 않는다).
   *
   * 연결된 소셜 계정만 본다. 이메일·CI·전화가 같은 회원이 있어도 알려 주지 않으며, 다른 서비스에만
   * 가입했거나 이 서비스 동의를 철회한 회원도 null 이다(`assertClientMember` 와 같은 경계).
   */
  async findSocialMember(
    client: OauthClient,
    provider: SocialProvider,
    providerUserId: string,
  ): Promise<string | null> {
    this.assertAutoGrant(client);
    const account = await this.socialAccountRepo.findOne({
      where: { provider, providerUserId },
      relations: ['user'],
    });
    if (!account) return null;
    this.assertActive(account.user);
    const grant = await this.oauthGrantRepo.findOne({
      where: {
        userId: account.userId,
        clientId: client.clientId,
        status: GrantStatus.ACTIVE,
      },
    });
    return grant ? account.userId : null;
  }

  // --- Profile & Grant Management ---

  async updateProfile(userId: string, data: Partial<User>) {
    const patch: Partial<User> = {};
    let phoneChanged = false;
    for (const field of SELF_EDITABLE_PROFILE_FIELDS) {
      if (data[field] !== undefined) patch[field] = data[field] as any;
    }

    // 닉네임은 필수 항목이지만 비워 둔 채로 넘어올 수 있다 — 그때는 이름으로 채운다.
    // 여기서 채우지 않으면 가입 완료 판정을 통과하지 못해 가입 화면을 벗어날 수 없다.
    if (patch.nickname !== undefined && !String(patch.nickname ?? '').trim()) {
      const name = patch.name ?? (await this.getUserById(userId)).name;
      patch.nickname = (name ?? '').trim();
    }

    // 전화번호는 연락처 필드다. 직접 입력한 번호로는 문자 로그인이 되지 않는다(isPhoneTrusted).
    // 본인이 자유롭게 고칠 수 있고, 형식 정규화와 중복 확인만 한다. 단, 문자가 유일한 로그인 수단이면
    // 미확인 번호로 바꾸는 순간 다시 들어올 길이 없어지므로 새 번호를 확인한 뒤에만 바꾼다(changeVerifiedPhone).
    // 직접 입력한 번호는 출처가 확인되지 않았으므로 phoneVerified=false 로 내린다 —
    // 알림톡·결제처럼 «주인이 확인된 번호»가 필요한 곳은 그 컬럼을 봐야 한다.
    if (data.phone !== undefined) {
      const phone = parsePhone(data.phone as string);
      if (!phone) {
        throw new BadRequestException('전화번호 형식이 올바르지 않습니다.');
      }

      const current = await this.getUserById(userId);
      if (phone !== current.phone) {
        await this.assertPhoneNotTaken(userId, phone);
        if (!current.loginEmail && !(await this.socialAccountRepo.existsBy({ userId }))) {
          if (!parseKoreanMobile(phone)) {
            throw new BadRequestException(
              '지금은 문자로만 로그인할 수 있어 국내 휴대폰 번호로만 바꿀 수 있습니다. 다른 번호를 쓰려면 소셜 계정이나 이메일 로그인을 먼저 연결해주세요.',
            );
          }
          throw new ConflictException({
            statusCode: 409,
            message: '새 번호를 문자로 확인해야 바꿀 수 있습니다.',
            code: PHONE_VERIFICATION_REQUIRED,
          });
        }
        patch.phone = phone;
        patch.phoneVerified = false;
        phoneChanged = true;
      }
    }

    if (Object.keys(patch).length > 0) {
      await this.userRepo.update(userId, {
        ...patch,
        // 이관 표식(memberImports)은 재실행·되돌리기 기준이라 지우지 않고, 번호가 바뀐 사실만 남긴다(isPhoneTrusted).
        ...(phoneChanged && {
          metadata: () => PHONE_CHANGED_METADATA,
        }),
      });
    }
    return this.getMyProfile(userId);
  }

  /** 문자 코드로 확인한 새 번호로 바꾼다. 확인된 번호라 이 번호로 계속 문자 로그인할 수 있다. */
  async changeVerifiedPhone(userId: string, verifiedPhone: string) {
    await this.userRepo.manager.transaction(async (manager) => {
      const owners = await this.lockPhoneOwners(manager, verifiedPhone);
      if (owners.some((owner) => owner.id !== userId)) {
        throw new ConflictException('이미 다른 계정에서 사용 중인 전화번호입니다.');
      }
      const user = await manager.findOne(User, {
        where: { id: userId }, lock: { mode: 'pessimistic_write' },
      });
      if (!user || user.status !== UserStatus.ACTIVE) throw new UnauthorizedException();
      await manager.update(User, userId, {
        phone: verifiedPhone,
        phoneVerified: true,
        ...(user.phone !== verifiedPhone && { metadata: () => PHONE_CHANGED_METADATA }),
      });
    });
  }

  async getSocialAccounts(userId: string) {
    return this.socialAccountRepo.find({ where: { userId } });
  }

  async unlinkSocialAccount(userId: string, provider: SocialProvider) {
    await this.userRepo.manager.transaction(async (manager) => {
      // Serialize both kinds of unlink so concurrent requests cannot remove the last credential.
      const user = await manager.findOne(User, {
        where: { id: userId }, lock: { mode: 'pessimistic_write' },
      });
      if (!user) throw new UnauthorizedException();
      const accounts = await manager.find(UserSocialAccount, { where: { userId } });
      if (!accounts.some((account) => account.provider === provider)) return;
      if (accounts.length <= 1 && !user.loginEmail) {
        throw new BadRequestException('최소 하나 이상의 로그인 수단이 필요합니다.');
      }
      await manager.delete(UserSocialAccount, { userId, provider });
    });
  }

  /** 동의 화면 없이 회원을 다루는 서비스 서버용 경로는 동의 생략(autoGrant) 서비스만 쓴다. */
  assertAutoGrant(client: OauthClient) {
    if (!client.autoGrant) {
      throw new ForbiddenException('동의 화면을 생략하도록 등록된 서비스만 사용할 수 있습니다.');
    }
  }

  /**
   * 서비스가 다른 회원의 로그인 수단을 건드리지 못하게, 그 서비스에 동의가 살아 있는 회원인지 본다.
   * 동의 화면 없이 회원을 다루는 경로라 동의 생략(autoGrant) 서비스만 쓸 수 있다.
   */
  async assertClientMember(client: OauthClient, userId: string) {
    this.assertAutoGrant(client);
    const grant = await this.oauthGrantRepo.findOne({
      where: { userId, clientId: client.clientId, status: GrantStatus.ACTIVE },
    });
    if (!grant) throw new NotFoundException('회원을 찾을 수 없습니다.');
  }

  /**
   * 로그인한 회원에게 소셜 계정을 추가로 잇는다(내 정보 화면의 "연결").
   *
   * 소셜 계정은 로그인할 때 자동으로 기존 회원에 붙지 않는다 — 본인이 로그인한 상태에서
   * 직접 인증을 거친 것만 잇는다. 이미 다른 회원의 로그인 수단이면 거절한다(옮기지 않는다).
   */
  async linkSocialAccount(
    userId: string,
    provider: SocialProvider,
    profile: { providerUserId: string } & Record<string, any>,
  ) {
    try {
      await this.userRepo.manager.transaction(async (manager) => {
        const user = await manager.findOne(User, {
          where: { id: userId }, lock: { mode: 'pessimistic_write' },
        });
        if (!user) throw new UnauthorizedException();
        this.assertActive(user);

        const owner = await manager.findOne(UserSocialAccount, {
          where: { provider, providerUserId: profile.providerUserId },
        });
        if (owner && owner.userId !== userId) {
          throw new ConflictException('이미 다른 회원에 연결된 계정입니다.');
        }
        if (owner) return;

        if (await manager.findOne(UserSocialAccount, { where: { userId, provider } })) {
          throw new ConflictException(
            '같은 종류의 계정이 이미 연결되어 있습니다. 해제한 뒤 다시 연결해주세요.',
          );
        }
        await manager.save(
          manager.create(UserSocialAccount, {
            userId,
            provider,
            providerUserId: profile.providerUserId,
            rawProfile: profile.raw || profile,
            syncedAt: new Date(),
          }),
        );
      });
    } catch (error: any) {
      // 같은 소셜 계정을 두 회원이 동시에 이으려 하면 유니크 제약이 막는다.
      if (error?.code === '23505') {
        throw new ConflictException('이미 다른 회원에 연결된 계정입니다.');
      }
      throw error;
    }
  }

  async getGrants(userId: string) {
    return this.oauthGrantRepo.find({
      where: { userId, status: GrantStatus.ACTIVE },
      relations: ['client'],
    });
  }

  async revokeGrant(userId: string, clientId: string) {
    await this.oauthGrantRepo.update(
      { userId, clientId },
      { status: GrantStatus.REVOKED },
    );
  }

  // --- Social Provider Integration ---

  async getKakaoProfile(code: string, redirectUri: string) {
    const tokenRes = await axios.post(
      'https://kauth.kakao.com/oauth/token',
      qs.stringify({
        grant_type: 'authorization_code',
        client_id: process.env.API_KAKAO_CLIENT_ID,
        client_secret: process.env.API_KAKAO_CLIENT_SECRET,
        redirect_uri: redirectUri,
        code,
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
    );

    return this.getKakaoProfileByToken(tokenRes.data.access_token);
  }

  /** 카카오 액세스 토큰으로 프로필을 읽는다. 인가 코드 로그인과 토큰 교환 로그인이 함께 쓴다. */
  async getKakaoProfileByToken(accessToken: string) {
    const userRes = await axios.get('https://kapi.kakao.com/v2/user/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    const { id, kakao_account: account } = userRes.data;

    // 카카오는 '+82 10-0000-0000' 형태로 준다. 해외 계정이면 국가번호가 +82 가 아니므로
    // 저장 형식 판단은 parsePhone 에 맡긴다(국내는 01000000000, 해외는 E.164).
    const phone = parsePhone(account?.phone_number);

    let gender = account?.gender;
    if (gender === 'male') gender = 'M';
    else if (gender === 'female') gender = 'F';
    else gender = 'U';

    let birthDate: string | null = null;
    if (account?.birthyear && account?.birthday) {
      // birthday: MMDD
      birthDate = `${account.birthyear}-${account.birthday.slice(
        0,
        2,
      )}-${account.birthday.slice(2)}`;
    }

    return {
      providerUserId: String(id),
      email: account?.email,
      // 🔴 `profile.nickname` 은 닉네임이지 실명이 아니다. 카카오의 실명은
      //    `kakao_account.name` 이고 별도 동의 항목이라 안 올 수 있다.
      //    실명을 못 받으면 비워 둔다 — 닉네임을 실명 칸에 넣으면 가입 완료로
      //    잘못 판정돼 사용자가 이름을 적을 기회를 잃는다.
      name: account?.name ?? null,
      nickname: account?.profile?.nickname ?? null,
      profileImageUrl: account?.profile?.profile_image_url,
      phone,
      gender,
      birthDate,
      ci: account?.ci,
      raw: userRes.data,
    };
  }

  async getNaverProfile(code: string, state: string) {
    const tokenRes = await axios.post(
      'https://nid.naver.com/oauth2.0/token',
      qs.stringify({
        grant_type: 'authorization_code',
        client_id: process.env.API_NAVER_CLIENT_ID,
        client_secret: process.env.API_NAVER_CLIENT_SECRET,
        code,
        state,
      }),
    );

    return this.getNaverProfileByToken(tokenRes.data.access_token);
  }

  /** 네이버 액세스 토큰으로 프로필을 읽는다. */
  async getNaverProfileByToken(accessToken: string) {
    const userRes = await axios.get('https://openapi.naver.com/v1/nid/me', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    const {
      id,
      email,
      name,
      nickname,
      profile_image,
      ci,
      gender,
      mobile,
      birthyear,
      birthday,
    } = userRes.data.response;

    let birthDate: string | null = null;
    if (birthyear && birthday) {
      // birthday: MM-DD
      birthDate = `${birthyear}-${birthday}`;
    }

    return {
      providerUserId: id,
      email,
      // 네이버는 실명(name)과 닉네임(nickname)을 따로 준다. 섞지 않는다.
      name: name ?? null,
      nickname: nickname ?? null,
      profileImageUrl: profile_image,
      phone: parsePhone(mobile),
      gender: gender || 'U',
      birthDate,
      ci,
      raw: userRes.data,
    };
  }

  async getGoogleProfile(code: string, redirectUri: string) {
    const tokenRes = await axios.post(
      'https://oauth2.googleapis.com/token',
      qs.stringify({
        grant_type: 'authorization_code',
        client_id: process.env.API_GOOGLE_CLIENT_ID,
        client_secret: process.env.API_GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        code,
      }),
    );

    return this.getGoogleProfileByToken(tokenRes.data.access_token);
  }

  /** 구글 액세스 토큰으로 프로필을 읽는다. */
  async getGoogleProfileByToken(accessToken: string) {
    const userRes = await axios.get(
      'https://www.googleapis.com/oauth2/v3/userinfo',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );

    const { sub, email, name, picture } = userRes.data;
    return {
      providerUserId: sub,
      email,
      name,
      profileImageUrl: picture,
      raw: userRes.data,
    };
  }

  /** 다른 계정이 이미 쓰고 있는 번호인지 확인한다. */
  private async assertPhoneNotTaken(userId: string, phone: string) {
    const owner = await this.userRepo.findOneBy({ phone });
    if (owner && owner.id !== userId) {
      throw new BadRequestException(
        '이미 다른 계정에서 사용 중인 전화번호입니다.',
      );
    }
  }

  async createEmailSession(userId: string, verifiedEmail: string) {
    return this.userRepo.manager.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId }, lock: { mode: 'pessimistic_write' },
      });
      if (!user || user.status !== UserStatus.ACTIVE || user.loginEmail !== verifiedEmail) {
        throw new UnauthorizedException('로그인할 수 없는 계정입니다.');
      }
      return this.issueTemporarySession(userId, manager);
    });
  }

  /**
   * 문자 코드로 확인한 번호의 회원으로 로그인한다. 그 번호를 쓰는 계정이 하나도 없으면 새로 가입시킨다
   * (이름 등은 웹의 가입 정보 화면이 받는다).
   * 🔴 코드가 맞은 뒤에만 부른다 — 여기서 나가는 안내는 번호 주인에게만 보여야 한다.
   */
  async createPhoneSession(verifiedPhone: string) {
    return this.userRepo.manager.transaction(async (manager) => {
      const owners = await this.lockPhoneOwners(manager, verifiedPhone);
      const member = await this.resolvePhoneMember(manager, owners);
      if (!member && owners.length) {
        throw new NotFoundException(
          '이 번호가 적힌 계정이 있지만 확인된 번호가 아니라 문자로 로그인할 수 없습니다. 전에 쓰던 소셜 계정이나 이메일로 로그인해주세요.',
        );
      }
      const user = member ?? await this.createPhoneUser(manager, verifiedPhone);
      return this.issueTemporarySession(user.id, manager);
    });
  }

  /**
   * 서비스 서버용 문자 로그인. 회원 규칙은 `createPhoneSession` 과 같지만 세션을 만들지 않고,
   * 번호를 쓰는 계정이 하나도 없으면 가입시키는 대신 null 을 준다(서비스가 이름을 받아 가입시킨다).
   */
  async loginWithVerifiedPhone(client: OauthClient, verifiedPhone: string) {
    this.assertAutoGrant(client);
    const member = await this.userRepo.manager.transaction(async (manager) => {
      const owners = await this.lockPhoneOwners(manager, verifiedPhone);
      const user = await this.resolvePhoneMember(manager, owners);
      if (!user && owners.length) await this.rejectTakenPhone(owners);
      return user;
    });
    return member && this.grantMemberProfile(client, member);
  }

  /** 서비스 서버용 문자 가입. 가입표로 확인한 번호에만 부른다. */
  async signupWithVerifiedPhone(
    client: OauthClient,
    verifiedPhone: string,
    profile: { name: string; birthDate?: string },
  ) {
    this.assertAutoGrant(client);
    const user = await this.userRepo.manager.transaction(async (manager) => {
      const owners = await this.lockPhoneOwners(manager, verifiedPhone);
      if (owners.length) await this.rejectTakenPhone(owners);
      return this.createPhoneUser(manager, verifiedPhone, profile);
    });
    return this.grantMemberProfile(client, user);
  }

  /**
   * 이 번호가 적힌 계정 전부(신뢰 여부와 무관). 잠근 뒤 읽으므로 그 사이 번호를 바꾼 회원은 빠진다.
   * `users.phone` 에는 유니크 제약이 없어, 같은 번호의 문자 가입 둘이 겹치지 않게 번호 단위로도 잠근다.
   */
  private async lockPhoneOwners(manager: EntityManager, phone: string): Promise<User[]> {
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`phone-login:${phone}`]);
    return manager.find(User, {
      where: { phone }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' },
    });
  }

  /** 문자로 확인한 번호가 가리키는 회원. 신뢰할 수 있는 번호의 계정이 없으면 null, 들여보낼 수 없으면 던진다. */
  private async resolvePhoneMember(manager: EntityManager, phoneOwners: User[]): Promise<User | null> {
    const owners = phoneOwners.filter(isPhoneTrusted);
    const active = owners.filter((user) => user.status === UserStatus.ACTIVE);
    if (active.length > 1) {
      throw new ConflictException(
        '이 번호를 쓰는 계정이 여러 개라 문자로 로그인할 수 없습니다. 다른 로그인 수단을 이용하거나 고객센터에 문의해주세요.',
      );
    }
    if (!active.length) {
      if (owners.length) this.assertActive(owners[0]);
      return null;
    }
    const [user] = active;
    // 번호를 가로채는 것(유심 복제 등)만으로 플랫폼 관리 권한을 얻지 못하게 한다.
    if (user.roles?.includes(UserRole.ADMIN)) {
      throw new ForbiddenException('관리자 계정은 문자로 로그인할 수 없습니다. 다른 로그인 수단을 이용해주세요.');
    }
    if (!user.phoneVerified) {
      await manager.update(User, user.id, { phoneVerified: true });
      user.phoneVerified = true;
    }
    return user;
  }

  private createPhoneUser(
    manager: EntityManager, phone: string, profile: { name: string; birthDate?: string } = { name: '' },
  ) {
    return manager.save(manager.create(User, { ...profile, phone, phoneVerified: true }));
  }

  /** 이미 계정에 적힌 번호라 가입시키지 않는다. 살아 있는 계정의 로그인 수단만 알려 준다. */
  private async rejectTakenPhone(owners: User[]): Promise<never> {
    const active = owners.filter((user) => user.status === UserStatus.ACTIVE);
    const methods = await Promise.all(active.map((user) => this.loginMethodsOf(user)));
    throw new ConflictException({
      statusCode: 409,
      message: '이미 가입된 정보입니다. 기존 로그인 수단을 사용해주세요.',
      code: ACCOUNT_EXISTS,
      methods: [...new Set(methods.flat())],
    });
  }

  /** 이메일·문자 코드 로그인의 짧은 세션. 갱신해도 1시간을 넘기지 않는다. */
  private async issueTemporarySession(userId: string, manager: EntityManager) {
    const sessionExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
    return {
      accessToken: this.issueAccessToken(userId),
      refreshToken: await this.issueRefreshToken(
        userId, undefined, sessionExpiresAt, manager.getRepository(RefreshToken),
      ),
      temporary: true,
    };
  }

  async refresh(token: string) {
    this.assertRefreshTokenValue(token);
    const record = await this.refreshTokenRepo.findOne({
      where: { token, expiresAt: MoreThan(new Date()) },
    });

    if (!record)
      throw new UnauthorizedException('유효하지 않은 리프레시 토큰입니다.');

    // SSO 교환으로 나간 리프레시 토큰으로는 브라우저 세션을 만들 수 없다.
    // 연동 서비스는 만료되면 authorize 를 다시 태워야 한다.
    if (record.clientId) {
      throw new UnauthorizedException(
        '세션 갱신에 사용할 수 없는 토큰입니다.',
      );
    }

    const sessionExpiresAt = record.sessionExpiresAt;
    if (sessionExpiresAt) {
      // Share the user lock with email changes/unlink: a refresh must not recreate a
      // revoked token after those transactions have finished deleting sessions.
      return this.userRepo.manager.transaction(async (manager) => {
        const user = await manager.findOne(User, {
          where: { id: record.userId }, lock: { mode: 'pessimistic_write' },
        });
        // 문자로 연 세션에는 loginEmail 이 없을 수 있다. 확인된 번호가 그 자리를 대신한다.
        if (!user || sessionExpiresAt.getTime() <= Date.now() ||
          !(user.loginEmail || (user.phone && user.phoneVerified)) || user.status !== UserStatus.ACTIVE) {
          throw new UnauthorizedException('로그인이 만료되었습니다. 다시 로그인해주세요.');
        }
        const tokens = manager.getRepository(RefreshToken);
        const consumed = await tokens.delete({
          id: record.id, token, expiresAt: MoreThan(new Date()),
        });
        if (consumed.affected !== 1) throw new UnauthorizedException('이미 사용한 리프레시 토큰입니다.');
        return {
          accessToken: this.issueAccessToken(record.userId, undefined, sessionExpiresAt),
          refreshToken: await this.issueRefreshToken(record.userId, undefined, sessionExpiresAt, tokens),
          temporary: true,
        };
      });
    }

    this.assertActive(await this.getUserById(record.userId));

    // Rotate: 기존 토큰 삭제 후 새로 발급
    const consumed = await this.refreshTokenRepo.delete({ id: record.id, token });
    if (consumed.affected !== 1) throw new UnauthorizedException('이미 사용한 리프레시 토큰입니다.');

    return {
      accessToken: this.issueAccessToken(record.userId, undefined, sessionExpiresAt),
      refreshToken: await this.issueRefreshToken(record.userId, undefined, sessionExpiresAt),
      temporary: Boolean(sessionExpiresAt),
    };
  }

  /**
   * SSO 리프레시 그랜트 — 연동 서비스가 **사용자 자격**을 이어 가는 유일한 길.
   *
   * 🔴 이게 없어서 연동 서비스는 로그인 15분 뒤부터 사용자 토큰을 잃었다.
   *    `POST /auth/refresh`(세션 갱신)는 SSO 발급분(`refresh_tokens.clientId`)을 거부하고,
   *    설령 통과시켜도 거기서 나오는 것은 표식 없는 **세션 토큰**이라 `/sso/*` 를 못 부른다.
   *    그래서 연동 서비스 쪽에는 «15분마다 다시 로그인시켜라» 말고 방법이 없었다.
   * 🔴 scope 는 **동의 이력**(`oauth_grants`)에서 가져온다. 리프레시가 동의보다 넓은 권한을
   *    만들어 내면 안 되고, 반대로 좁히면 갱신 뒤에 조용히 403 이 난다.
   * 🔴 리프레시 토큰은 **회전**한다. 쓰인 토큰은 즉시 버린다.
   */
  async refreshSsoToken(
    refreshToken: string,
    clientId: string,
    clientSecret: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const client = await verifyClientCredentials(
      this.oauthClientRepo,
      clientId,
      clientSecret,
    );
    if (!client)
      throw new UnauthorizedException('클라이언트 인증에 실패했습니다.');

    this.assertRefreshTokenValue(refreshToken);
    const record = await this.refreshTokenRepo.findOne({
      where: { token: refreshToken, expiresAt: MoreThan(new Date()) },
    });
    if (!record)
      throw new UnauthorizedException('유효하지 않은 리프레시 토큰입니다.');

    // 🔴 남의 서비스에 발급된 토큰으로 내 토큰을 받아 갈 수 없다.
    //    (브라우저 세션용 토큰도 여기서 걸린다 — 그쪽은 clientId 가 비어 있다.)
    if (record.clientId !== clientId) {
      throw new UnauthorizedException(
        '이 클라이언트에 발급된 리프레시 토큰이 아닙니다.',
      );
    }

    // 연동 서비스 리프레시 토큰은 30일이라, 여기서 안 막으면 탈퇴 뒤에도 그만큼 이어진다.
    this.assertActive(await this.getUserById(record.userId));
    await this.assertClientAccess(client, record.userId);

    const grant = await this.oauthGrantRepo.findOneBy({
      userId: record.userId,
      clientId,
    });
    const scope = (grant?.grantedScopes?.length
      ? grant.grantedScopes
      : ['openid', 'profile']
    ).join(' ');

    await this.refreshTokenRepo.remove(record);

    return {
      accessToken: this.issueAccessToken(record.userId, { clientId, scope }),
      refreshToken: await this.issueRefreshToken(record.userId, clientId),
    };
  }

  /**
   * 🔴 빈 값으로 토큰을 찾지 않는다. TypeORM 은 값이 undefined·null 인 조건을 버리므로
   *    `where: { token: undefined }` 는 «아무 회원의 살아 있는 토큰 하나»가 된다 —
   *    자격 없이 남의 계정 토큰을 받아 갈 수 있던 구멍이다(2026-12-23).
   */
  private assertRefreshTokenValue(token: unknown): asserts token is string {
    if (typeof token !== 'string' || !token) {
      throw new UnauthorizedException('유효하지 않은 리프레시 토큰입니다.');
    }
  }

  async revokeRefreshToken(token: string) {
    this.assertRefreshTokenValue(token);
    await this.refreshTokenRepo.delete({ token });
  }

  /**
   * 본인에게 내려주는 프로필.
   *
   * 엔티티를 그대로 반환하면 `ci`(본인확인 고유값)·`stripeCustomerId`·`metadata`(운영자 자유 필드)까지
   * 브라우저로 나간다. 본인 데이터라 유출은 아니지만 프론트가 쓸 일이 없는 값들이라 골라서 내린다.
   * (`roles` 는 관리 콘솔의 ADMIN 판정에 실제로 쓰이므로 포함한다.)
   */
  async getMyProfile(userId: string) {
    const u = await this.getUserById(userId);
    return {
      id: u.id,
      email: u.email,
      loginEmail: u.loginEmail,
      name: u.name,
      nickname: u.nickname,
      profileImageUrl: u.profileImageUrl,
      birthDate: u.birthDate,
      gender: u.gender,
      phone: u.phone,
      phoneVerified: u.phoneVerified,
      zipCode: u.zipCode,
      address: u.address,
      detailAddress: u.detailAddress,
      addressCountry: u.addressCountry,
      addressCity: u.addressCity,
      addressState: u.addressState,
      company: u.company,
      roles: u.roles,
      status: u.status,
      createdAt: u.createdAt,
    };
  }

  /** 탈퇴·차단 계정은 어떤 길로도 새 토큰을 받지 못한다. 이메일 로그인 쪽 검사와 같은 문구다. */
  private assertActive(user: User): void {
    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('로그인할 수 없는 계정입니다.');
    }
  }

  async getUserById(id: string): Promise<User> {
    const user = await this.userRepo.findOneBy({ id });
    if (!user) throw new UnauthorizedException('사용자를 찾을 수 없습니다.');
    return user;
  }

  /**
   * 액세스 토큰. `sso` 를 주면 연동 서비스용 토큰으로 표식(typ/aud/scope)을 붙인다.
   * 표식이 없는 토큰은 브라우저 세션 토큰이다.
   */
  private issueAccessToken(
    userId: string,
    sso?: { clientId: string; scope: string },
    sessionExpiresAt?: Date | null,
  ): string {
    const payload = sso
      ? { sub: userId, typ: SSO_TOKEN_TYPE, aud: sso.clientId, scope: sso.scope }
      : { sub: userId };
    const expiresIn = sessionExpiresAt
      ? Math.min(15 * 60, Math.floor((sessionExpiresAt.getTime() - Date.now()) / 1000))
      : 15 * 60;
    if (expiresIn <= 0) throw new UnauthorizedException('로그인이 만료되었습니다.');
    return this.jwtService.sign(payload, { expiresIn });
  }

  /**
   * 리프레시 토큰. SSO 교환으로 발급한 것은 `clientId` 를 남겨 세션용과 구분한다 —
   * 구분하지 않으면 연동 서비스가 이 토큰을 쿠키에 실어 `POST /auth/refresh` 로
   * 세션 액세스 토큰을 받아낼 수 있다(액세스 토큰에 표식을 붙인 의미가 사라진다).
   */
  private async issueRefreshToken(
    userId: string,
    clientId?: string,
    sessionExpiresAt?: Date | null,
    repository = this.refreshTokenRepo,
  ): Promise<string> {
    const token = randomBytes(40).toString('hex');
    const expiresAt = sessionExpiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await repository.save(
      repository.create({
        token,
        userId,
        expiresAt,
        clientId: clientId ?? null,
        sessionExpiresAt: sessionExpiresAt ?? null,
      }),
    );
    return token;
  }
}
