import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiExcludeEndpoint,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { isSessionToken } from '../common/utils/session-token.util.js';
import { LegalDocumentsService } from './legal-documents.service.js';
import {
  CONSENT_METHODS,
  ConsentMethod,
  LegalConsentsService,
  PLATFORM_SERVICE,
} from './legal-consents.service.js';

/**
 * 약관·방침 조회(공개)와 본인 동의 기록(브라우저 세션).
 *
 * 문서 조회에 인증을 걸지 않는다 — 약관은 가입 전에 읽을 수 있어야 하고,
 * 연동 서비스가 자기 `/terms`·`/privacy` 에서 이 본문을 받아 그린다.
 */
@ApiTags('약관·정책')
@Controller('legal')
export class LegalController {
  constructor(
    private readonly jwtService: JwtService,
    private readonly documents: LegalDocumentsService,
    private readonly consents: LegalConsentsService,
  ) {}

  @Get('documents')
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOperation({
    summary: '약관·방침 목록 (인증 불필요)',
    description:
      '서비스별 문서와 현행 시행일, 지난 판·예고판 목록을 돌려줘요. 본문은 문서 조회에서 받으세요.',
  })
  list() {
    return { services: this.documents.list() };
  }

  @Get('documents/:service/:document')
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOperation({
    summary: '약관·방침 본문 조회 (인증 불필요)',
    description:
      '마크다운 본문을 돌려줘요. `version` 을 비우면 현행판이에요. ' +
      '서비스는 본문을 복사해 두지 말고 여기서 받아 그리세요 — 개정이 플랫폼 한 곳에서 끝나요.',
  })
  @ApiParam({ name: 'service', description: '서비스 id', example: 'platform' })
  @ApiParam({ name: 'document', description: '문서 id', example: 'privacy' })
  @ApiQuery({
    name: 'version',
    required: false,
    description: '시행일(YYYY-MM-DD). 비우면 현행판',
  })
  @ApiQuery({
    name: 'locale',
    required: false,
    description: '번역본 언어(en, ja …). 없으면 한국어 원본을 줘요. 응답의 `locale` 이 실제로 준 언어예요',
  })
  get(
    @Param('service') service: string,
    @Param('document') document: string,
    @Query('version') version?: string,
    @Query('locale') locale?: string,
  ) {
    return this.documents.get(service, document, version || undefined, locale || undefined);
  }

  /** 내 동의 내역. `service` 를 주면 그 서비스 로그인 전에 받아야 할 문서도 함께 준다(동의 화면용) */
  @Get('consents')
  @ApiExcludeEndpoint()
  @Header('Cache-Control', 'private, no-store')
  async myConsents(@Req() req: any, @Query('service') service?: string) {
    const userId = this.sessionUserId(req);
    const target = service || PLATFORM_SERVICE;
    const marketing = this.documents.marketingOf(target);
    return {
      ...(await this.consents.listForUser(userId)),
      pending: await this.consents.pendingForService(userId, target),
      // 수신 동의는 처음 한 번만 묻는다. 이미 답했으면(거절 포함) 동의 화면에 다시 내지 않는다
      marketingPrompt:
        marketing && !(await this.consents.marketingState(userId, target))
          ? marketing
          : null,
    };
  }

  @Post('consents')
  @ApiExcludeEndpoint()
  async agree(
    @Req() req: any,
    @Body()
    body: {
      documents?: { service?: string; id?: string; version?: string }[];
      method?: string;
      marketing?: { service?: string; agreed?: boolean };
    },
  ) {
    const userId = this.sessionUserId(req);
    const method = body?.method as ConsentMethod;
    if (!CONSENT_METHODS.includes(method)) {
      throw new BadRequestException('method 가 올바르지 않습니다.');
    }
    const origin = { ip: req.ip, userAgent: req.headers?.['user-agent'] };
    const documents = (body?.documents ?? []).map((doc) => {
      if (
        typeof doc?.service !== 'string' ||
        typeof doc?.id !== 'string' ||
        typeof doc?.version !== 'string'
      ) {
        throw new BadRequestException('documents 형식이 올바르지 않습니다.');
      }
      return { service: doc.service, id: doc.id, version: doc.version };
    });
    // 수신 동의만 따로 묻는 경우(문서는 이미 동의)에는 문서 없이 올 수 있다
    if (documents.length) {
      await this.consents.record({ userId, documents, method, ...origin });
    }
    const marketing = body?.marketing;
    if (marketing) {
      if (typeof marketing.service !== 'string' || typeof marketing.agreed !== 'boolean') {
        throw new BadRequestException('marketing 형식이 올바르지 않습니다.');
      }
      await this.consents.setMarketing({
        userId,
        service: marketing.service,
        agreed: marketing.agreed,
        method: 'sso_connect',
        ...origin,
      });
    }
    return { success: true };
  }

  /** 내 정보의 수신 설정에서 켜고 끈다(철회 포함) */
  @Post('marketing')
  @ApiExcludeEndpoint()
  async setMarketing(
    @Req() req: any,
    @Body() body: { service?: string; agreed?: boolean },
  ) {
    const userId = this.sessionUserId(req);
    if (typeof body?.service !== 'string' || typeof body?.agreed !== 'boolean') {
      throw new BadRequestException('service 와 agreed 가 필요합니다.');
    }
    return this.consents.setMarketing({
      userId,
      service: body.service,
      agreed: body.agreed,
      method: 'settings',
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
    });
  }

  // 🔴 브라우저 세션만 받는다 — 동의는 본인이 화면을 보고 누른 것이어야 한다.
  //    연동 서비스의 SSO 토큰이나 API 키로 대신 동의를 적을 수 없다.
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
