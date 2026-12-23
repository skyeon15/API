import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { OauthClient } from './entities/oauth-client.entity.js';
import { AuthService } from './auth.service.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { UserRole } from '../users/entities/user.entity.js';

// 관리 콘솔에서 수정을 허용하는 필드만 골라낸다 (clientId/secret은 발급·재발급 전용)
const EDITABLE_FIELDS = [
  'clientName',
  'redirectUris',
  'logoUrl',
  'primaryColor',
  'themeConfig',
  'allowedScopes',
  'requiredScopes',
  'autoGrant',
  // 이 서비스의 수납 판매자 계정. 최종 사용자의 빌링키가 이 판매자로 발급된다
  // (`/sso/payments/*`). 비어 있으면 그 서비스는 정기결제를 쓸 수 없다.
  'payappSellerId',
  // 로그인 통과 요건: 적힌 서비스(clientId)의 관리자만 이 클라이언트로 로그인한다
  'requiredAccessOf',
  // 승인제 표시: 관리 콘솔이 접근 허용 목록을 보여줄지만 정한다(로그인은 막지 않는다)
  'requireApproval',
] as const;

/** 관리 콘솔(웹) 전용 SSO 클라이언트 관리 API — 외부 연동 문서에는 노출하지 않는다 */
@ApiExcludeController()
@Controller('auth/clients')
// 🔴 API 키로는 열지 않는다. 응답에 SSO 시크릿이 있어, 관리자 소유 키가 새면 전부 샌다.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class SsoAdminController {
  constructor(
    @InjectRepository(OauthClient)
    private readonly oauthClientRepo: Repository<OauthClient>,
    private readonly authService: AuthService,
  ) {}

  @Get()
  list() {
    return this.oauthClientRepo.find({ order: { createdAt: 'DESC' } });
  }

  @Post()
  create(@Body() body: Partial<OauthClient>) {
    const client = this.oauthClientRepo.create({
      clientId: body.clientId || randomBytes(12).toString('hex'),
      clientSecret: randomBytes(32).toString('hex'),
      clientName: body.clientName,
      redirectUris: body.redirectUris ?? [],
      logoUrl: body.logoUrl,
      themeConfig: body.themeConfig,
      allowedScopes: body.allowedScopes ?? ['openid', 'profile'],
      requiredScopes: body.requiredScopes ?? ['openid', 'profile'],
      autoGrant: body.autoGrant ?? false,
      payappSellerId: body.payappSellerId ?? null,
      requiredAccessOf: body.requiredAccessOf || null,
      requireApproval: body.requireApproval ?? false,
      ...(body.primaryColor ? { primaryColor: body.primaryColor } : {}),
    });
    return this.oauthClientRepo.save(client);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: Partial<OauthClient>) {
    const client = await this.findOrThrow(id);
    for (const field of EDITABLE_FIELDS) {
      if (body[field] !== undefined) (client as any)[field] = body[field];
    }
    return this.oauthClientRepo.save(client);
  }

  @Post(':id/regenerate-secret')
  async regenerateSecret(@Param('id') id: string) {
    const client = await this.findOrThrow(id);
    client.clientSecret = randomBytes(32).toString('hex');
    return this.oauthClientRepo.save(client);
  }

  // --- 서비스별 관리자 ---
  // 이 관리 콘솔 경로는 플랫폼 ADMIN 만 쓸 수 있다(컨트롤러 전체가 @Roles(ADMIN)).
  // 연동 서비스는 `GET /auth/userinfo` 의 `isServiceAdmin` 으로 자기 관리자를 판별한다.

  @Get(':id/admins')
  async listAdmins(@Param('id') id: string) {
    const client = await this.findOrThrow(id);
    return this.authService.listClientAdmins(client.clientId);
  }

  @Post(':id/admins')
  async addAdmin(
    @Param('id') id: string,
    @Body() body: { userId?: string; email?: string },
  ) {
    const client = await this.findOrThrow(id);
    return this.authService.addClientAdmin(client.clientId, body);
  }

  @Delete(':id/admins/:userId')
  async removeAdmin(
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    const client = await this.findOrThrow(id);
    return this.authService.removeClientAdmin(client.clientId, userId);
  }

  // --- 서비스별 접근 허용 ---
  // 관리자는 아니지만 이 서비스를 쓸 수 있는 사람. 연동 서비스는 userinfo 의
  // `hasServiceAccess`(관리자이거나 이 목록에 있음)로 판별한다.

  @Get(':id/access')
  async listAccess(@Param('id') id: string) {
    const client = await this.findOrThrow(id);
    return this.authService.listClientAccess(client.clientId);
  }

  @Post(':id/access')
  async addAccess(
    @Param('id') id: string,
    @Body() body: { userId?: string; email?: string },
  ) {
    const client = await this.findOrThrow(id);
    return this.authService.addClientAccess(client.clientId, body);
  }

  @Delete(':id/access/:userId')
  async removeAccess(@Param('id') id: string, @Param('userId') userId: string) {
    const client = await this.findOrThrow(id);
    return this.authService.removeClientAccess(client.clientId, userId);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    const client = await this.findOrThrow(id);
    await this.oauthClientRepo.remove(client);
    return { success: true };
  }

  private async findOrThrow(id: string): Promise<OauthClient> {
    const client = await this.oauthClientRepo.findOneBy({ id });
    if (!client)
      throw new NotFoundException('SSO 클라이언트를 찾을 수 없습니다.');
    return client;
  }
}
