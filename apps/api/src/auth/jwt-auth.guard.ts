import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { isSessionToken } from '../common/utils/session-token.util.js';

/** 브라우저 세션 쿠키 전용. SSO 액세스 토큰은 쿠키에 실려 와도 세션이 아니다. */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const token = req.cookies?.access_token;

    if (!token) throw new UnauthorizedException('로그인이 필요합니다.');

    let payload: unknown;
    try {
      payload = this.jwtService.verify(token);
    } catch {
      throw new UnauthorizedException('유효하지 않은 토큰입니다.');
    }
    if (!isSessionToken(payload)) {
      throw new UnauthorizedException('유효하지 않은 토큰입니다.');
    }
    req['userId'] = payload.sub;
    return true;
  }
}
