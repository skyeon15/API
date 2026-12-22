import { Controller, Get, Header, Headers, NotFoundException, Param } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OauthClient } from '../auth/entities/oauth-client.entity.js';
import { authenticateServiceClient } from '../auth/service-client-auth.js';
import { LegalConsentsService } from './legal-consents.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 연동 서비스 서버가 자기 서비스의 마케팅 수신 동의를 읽는다(서비스 Basic 인증, `/sso/members` 와 같다).
 * 🔴 광고성 메시지를 보내기 직전에 여기서 확인한다 — 서비스가 복사해 둔 값은 회원이 철회한 뒤에도 남는다.
 */
@ApiExcludeController()
@Controller('sso')
export class SsoMarketingController {
  constructor(
    @InjectRepository(OauthClient)
    private readonly clients: Repository<OauthClient>,
    private readonly consents: LegalConsentsService,
  ) {}

  /** 지금 수신에 동의한 회원 전부 */
  @Get('marketing-consents')
  @Header('Cache-Control', 'private, no-store')
  async agreed(@Headers('authorization') authorization: string | undefined) {
    const client = await authenticateServiceClient(this.clients, authorization);
    return { members: await this.consents.marketingAgreedMembers(client.clientId) };
  }

  /** 한 회원의 현재 상태. 한 번도 답하지 않았으면 `agreed: null` */
  @Get('members/:id/marketing-consent')
  @Header('Cache-Control', 'private, no-store')
  async one(
    @Headers('authorization') authorization: string | undefined,
    @Param('id') id: string,
  ) {
    const client = await authenticateServiceClient(this.clients, authorization);
    if (!UUID.test(id)) throw new NotFoundException('회원을 찾을 수 없습니다.');
    const state = await this.consents.marketingState(id, client.clientId);
    return state ?? { agreed: null, updatedAt: null };
  }
}
