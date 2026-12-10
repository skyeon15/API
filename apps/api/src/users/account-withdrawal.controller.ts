import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Req,
  Res,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { isSessionToken } from '../common/utils/session-token.util.js';
import { COOKIE_OPTIONS } from '../auth/session-cookie.util.js';
import { AccountWithdrawalService } from './account-withdrawal.service.js';

/**
 * 본인 탈퇴. 🔴 브라우저 세션만 받는다 — API 키·SSO 토큰으로 남의 계정이나
 * 연동 서비스가 사용자를 대신 탈퇴시킬 수 없어야 한다.
 */
@ApiExcludeController()
@Controller('auth/me/withdrawal')
export class AccountWithdrawalController {
  constructor(
    private readonly jwtService: JwtService,
    private readonly withdrawal: AccountWithdrawalService,
  ) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  async preview(@Req() req: any) {
    return this.withdrawal.preview(this.sessionUserId(req));
  }

  @Post()
  async withdraw(
    @Req() req: any,
    @Body() body: { confirm?: boolean },
    @Res({ passthrough: true }) res: any,
  ) {
    const userId = this.sessionUserId(req);
    if (body?.confirm !== true) throw new BadRequestException('탈퇴 확인이 필요합니다.');
    await this.withdrawal.withdraw(userId);
    res.clearCookie('access_token', COOKIE_OPTIONS);
    res.clearCookie('refresh_token', COOKIE_OPTIONS);
    return { success: true };
  }

  private sessionUserId(req: any): string {
    const token = req.cookies?.access_token;
    if (token) {
      try {
        const payload = this.jwtService.verify(token);
        if (isSessionToken(payload)) return payload.sub;
      } catch {
        // 만료·위조는 미로그인과 같다
      }
    }
    throw new UnauthorizedException('로그인이 필요합니다.');
  }
}
