import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApiKey } from '../../admin/entities/api-key.entity.js';
import { ApiServiceGrant } from '../../admin/entities/api-service-grant.entity.js';
import { MEMBER_SESSION_KEY } from '../decorators/member-session.decorator.js';
import { SERVICE_KEY } from '../decorators/service.decorator.js';
import { hasServiceGrant } from '../utils/service-grant.util.js';
import { isSessionToken } from '../utils/session-token.util.js';

/**
 * Accepts either:
 *   - A valid Bearer API key with the required service permission, or
 *   - A valid session cookie (access_token JWT), or
 *   - A valid Bearer JWT.
 *
 * 자격이 확인돼도 `@Service` 로 표시된 API 가 그 회원에게 열려 있어야 한다(`api_service_grants`).
 * 예외는 세션으로 부른 `@MemberSession()` — 회원이면 누구나 쓰는 기능이다.
 *
 * Sets request.apiKey when authenticated via API key.
 * Sets request.userId when authenticated via session/JWT.
 */
@Injectable()
export class ApiKeyOrSessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwtService: JwtService,
    @InjectRepository(ApiKey)
    private readonly apiKeyRepository: Repository<ApiKey>,
    @InjectRepository(ApiServiceGrant)
    private readonly grantRepository: Repository<ApiServiceGrant>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();

    const requiredService = this.reflector.getAllAndOverride<string>(
      SERVICE_KEY,
      [context.getHandler(), context.getClass()],
    );

    const memberSession = this.reflector.getAllAndOverride<boolean>(
      MEMBER_SESSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    // 자격은 맞는데 권한이 없으면 401 이 아니라 403 이다(웹은 401 을 로그아웃으로 다룬다).
    let denied = false;

    // 1. Try Bearer token (API Key or JWT)
    const authHeader: string | undefined = req.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];

      // 1-a. Try as API Key
      const apiKey = token
        ? await this.apiKeyRepository.findOne({ where: { key: token, isActive: true } })
        : null;
      if (apiKey) {
        // @Service 가 없는 곳은 API 키로 열지 않는다(기본 닫힘).
        if (
          requiredService &&
          apiKey.allowedServices?.includes(requiredService) &&
          (await hasServiceGrant(this.grantRepository, apiKey.userId, requiredService))
        ) {
          req.apiKey = apiKey;
          req['userId'] = apiKey.userId;
          return true;
        }
        denied = true;
      }

      // 1-b. Try as JWT (세션 토큰만. SSO 액세스 토큰은 여기로 들어와도 거부한다)
      const userId = this.sessionUserId(token);
      if (userId) {
        if (await this.sessionAllowed(userId, requiredService, memberSession)) {
          req['userId'] = userId;
          return true;
        }
        denied = true;
      }
    }

    // 2. Try session cookie
    const cookieToken: string | undefined = req.cookies?.access_token;
    if (cookieToken) {
      const userId = this.sessionUserId(cookieToken);
      if (userId) {
        if (await this.sessionAllowed(userId, requiredService, memberSession)) {
          req['userId'] = userId;
          return true;
        }
        denied = true;
      }
    }

    if (denied) {
      throw new ForbiddenException('이 API를 사용할 권한이 없습니다. 관리자 승인이 필요합니다.');
    }

    throw new UnauthorizedException('로그인 또는 유효한 API 키가 필요합니다.');
  }

  /**
   * SSO 액세스 토큰은 세션이 아니다. 연동 서비스가 받은 토큰을 실어
   * 결제·프로필 API 를 호출하는 것을 막는다(scope 동의 우회).
   */
  private sessionUserId(token: string): string | undefined {
    try {
      const payload = this.jwtService.verify(token);
      return isSessionToken(payload) ? payload.sub : undefined;
    } catch {
      return undefined;
    }
  }

  private async sessionAllowed(
    userId: string,
    service: string | undefined,
    memberSession: boolean | undefined,
  ): Promise<boolean> {
    if (!service || memberSession) return true;
    return hasServiceGrant(this.grantRepository, userId, service);
  }
}
