import {
  Controller,
  Get,
  Patch,
  Post,
  Delete,
  Body,
  UnauthorizedException,
  Param,
  NotFoundException,
  UseGuards,
  Req,
  Query,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from './entities/user.entity.js';
import { PaymentMethod } from './entities/payment-method.entity.js';
import { PaymentMethodUsage } from './entities/payment-method-usage.entity.js';
import { PayappSeller } from './entities/payapp-seller.entity.js';
import { PaymentTransaction } from './entities/payment-transaction.entity.js';
import { CashReceipt } from './entities/cash-receipt.entity.js';
import { ApiKey } from '../admin/entities/api-key.entity.js';
import { ApiServiceGrant } from '../admin/entities/api-service-grant.entity.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { ApiKeyOrSessionGuard } from '../common/guards/api-key-or-session.guard.js';
import { MemberSession } from '../common/decorators/member-session.decorator.js';
import { isServiceValue } from '../common/service-registry.js';
import { Service } from '../common/decorators/service.decorator.js';
import {
  ApiBody,
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiQuery,
} from '@nestjs/swagger';
import { randomBytes } from 'crypto';
import { PaymentService } from './payment.service.js';
import { StripeService } from './stripe.service.js';
import { resolveApiBaseUrl } from '../common/utils/request-url.util.js';
import {
  RegisterSellerDto,
  CheckSellerIdDto,
  UpdateSellerDto,
  RegisterPaymentDto,
  UpdatePaymentDto,
  ChargeCardDto,
  RequestPaymentDto,
  RequestPaymentResponseDto,
  CancelTransactionDto,
  IssueCashReceiptDto,
  RegisterStripeCardDto,
  CreateStripePaymentIntentDto,
  ChargeStripeDto,
  RefundStripeDto,
  PayappSellerResponseDto,
  CheckSellerIdResponseDto,
  SuccessResponseDto,
} from './dto/profile.dto.js';

// 판매자·결제 관련 엔드포인트는 세션 쿠키 또는 API 키(Bearer)로 호출 가능.
// 단, 'me'·'api-keys'(아래 @ApiExcludeEndpoint/JwtAuthGuard)는 세션 쿠키 전용으로 유지.
@ApiTags('결제')
@ApiBearerAuth('api-key')
@UseGuards(ApiKeyOrSessionGuard)
@Service('payment')
@Controller('profile')
export class ProfileController {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(PaymentMethod)
    private readonly paymentRepo: Repository<PaymentMethod>,
    @InjectRepository(PaymentMethodUsage)
    private readonly usageRepo: Repository<PaymentMethodUsage>,
    @InjectRepository(PayappSeller)
    private readonly sellerRepo: Repository<PayappSeller>,
    @InjectRepository(PaymentTransaction)
    private readonly txRepo: Repository<PaymentTransaction>,
    @InjectRepository(CashReceipt)
    private readonly receiptRepo: Repository<CashReceipt>,
    @InjectRepository(ApiKey)
    private readonly apiKeyRepo: Repository<ApiKey>,
    @InjectRepository(ApiServiceGrant)
    private readonly grantRepo: Repository<ApiServiceGrant>,
    private readonly paymentService: PaymentService,
    private readonly stripeService: StripeService,
  ) {}

  private getUserId(req: any): string {
    const userId = req['userId'];
    if (!userId) throw new UnauthorizedException('로그인이 필요합니다.');
    return userId;
  }


  @Get('me')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: '내 정보 상세 조회' })
  async getMe(@Req() req: any) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    return user;
  }

  @Patch('me')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: '내 정보 수정' })
  async updateMe(
    @Req() req: any,
    @Body() dto: Partial<Pick<User, 'name' | 'company'>>,
  ) {
    const userId = this.getUserId(req);
    // 🔴 본문을 그대로 저장하지 않는다. 타입의 Pick 은 실행 중에는 아무것도 막지 않아,
    //    `{ "roles": ["ADMIN"] }` 을 보낸 일반 회원이 관리자가 됐다(2026-12-23).
    const patch: Partial<Pick<User, 'name' | 'company'>> = {};
    if (typeof dto?.name === 'string') patch.name = dto.name;
    if (typeof dto?.company === 'string') patch.company = dto.company;
    if (Object.keys(patch).length > 0) {
      await this.userRepo.update(userId, patch);
    }
    return this.userRepo.findOneBy({ id: userId });
  }

  // ── API Key Management ──────────────────────────────────────────────────

  /** 관리자가 나에게 열어 준 API. 키에는 이 안의 것만 켤 수 있다. */
  @Get('api-services')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  async getApiServices(@Req() req: any): Promise<string[]> {
    const rows = await this.grantRepo.findBy({ userId: this.getUserId(req) });
    return rows.map((row) => row.service);
  }

  @Get('api-keys')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: '내 API 키 목록' })
  async getApiKeys(@Req() req: any) {
    const userId = this.getUserId(req);
    return this.apiKeyRepo.find({ where: { userId } });
  }

  @Post('api-keys')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: 'API 키 생성' })
  async createApiKey(@Req() req: any, @Body('name') name: string) {
    const userId = this.getUserId(req);
    const key = randomBytes(32).toString('hex');
    const apiKey = this.apiKeyRepo.create({
      userId,
      name: name || 'Default Key',
      key,
      isActive: true,
      allowedServices: [],
    });
    return this.apiKeyRepo.save(apiKey);
  }

  @Patch('api-keys/:id')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: 'API 키 수정' })
  async updateApiKey(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: Partial<Pick<ApiKey, 'name' | 'isActive' | 'allowedServices'>>,
  ) {
    const userId = this.getUserId(req);
    const apiKey = await this.apiKeyRepo.findOneBy({ id, userId });
    if (!apiKey) throw new NotFoundException('API 키를 찾을 수 없습니다.');

    // 🔴 허용한 칸만 옮긴다. `userId` 까지 받으면 키 소유자를 관리자로 바꿔 그 사람 자격을 얻는다.
    if (typeof dto?.name === 'string') apiKey.name = dto.name;
    if (typeof dto?.isActive === 'boolean') apiKey.isActive = dto.isActive;
    if (Array.isArray(dto?.allowedServices)) {
      const next: unknown[] = [...new Set(dto.allowedServices)];
      if (!next.every(isServiceValue)) {
        throw new BadRequestException('서비스 목록이 올바르지 않습니다.');
      }
      // 새로 켜는 것만 본다. 권한이 거둬진 서비스가 키에 남아 있어도 가드가 막고, 끄는 것은 언제나 된다.
      const granted = await this.getApiServices(req);
      const denied = next.filter(
        (service) => !granted.includes(service) && !apiKey.allowedServices?.includes(service),
      );
      if (denied.length) {
        throw new ForbiddenException('관리자가 열어 준 API만 켤 수 있습니다.');
      }
      apiKey.allowedServices = next;
    }
    return this.apiKeyRepo.save(apiKey);
  }

  @Delete('api-keys/:id')
  @MemberSession()
  @UseGuards(JwtAuthGuard)
  @ApiExcludeEndpoint()
  @ApiOperation({ summary: 'API 키 삭제' })
  async deleteApiKey(@Req() req: any, @Param('id') id: string) {
    const userId = this.getUserId(req);
    const apiKey = await this.apiKeyRepo.findOneBy({ id, userId });
    if (!apiKey) throw new NotFoundException('API 키를 찾을 수 없습니다.');
    await this.apiKeyRepo.remove(apiKey);
    return { success: true };
  }

  // ── Seller Management ──────────────────────────────────────────────────

  @Get('sellers')
  @ApiOperation({ summary: '내 판매자 계정 목록' })
  @ApiOkResponse({ type: [PayappSellerResponseDto] })
  async getSellers(@Req() req: any) {
    const userId = this.getUserId(req);
    return this.sellerRepo.find({ where: { userId, isActive: true } });
  }

  @Post('sellers')
  @ApiOperation({ summary: '판매자 계정 등록' })
  @ApiCreatedResponse({ type: PayappSellerResponseDto })
  async registerSeller(@Req() req: any, @Body() body: RegisterSellerDto) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    return this.paymentService.registerSeller(user, body);
  }

  @Post('sellers/check-id')
  @ApiOperation({ summary: '판매자 아이디 중복 확인' })
  @ApiCreatedResponse({ type: CheckSellerIdResponseDto })
  async checkSellerId(@Body() body: CheckSellerIdDto) {
    if (!body?.sellerId) throw new BadRequestException('아이디를 입력해주세요.');
    return this.paymentService.checkSellerId(body.sellerId);
  }

  @Patch('sellers/:id')
  @ApiOperation({ summary: '판매자 계정 정보 수정 (메모)' })
  @ApiOkResponse({ type: PayappSellerResponseDto })
  async updateSeller(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: UpdateSellerDto,
  ) {
    const userId = this.getUserId(req);
    const seller = await this.sellerRepo.findOneBy({ id, userId });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');

    if (typeof body.memo === 'string') seller.memo = body.memo.trim() || null;
    return this.sellerRepo.save(seller);
  }

  @Delete('sellers/:id')
  @ApiOperation({ summary: '판매자 계정 삭제' })
  @ApiOkResponse({ type: SuccessResponseDto })
  async deleteSeller(@Req() req: any, @Param('id') id: string) {
    const userId = this.getUserId(req);
    const seller = await this.sellerRepo.findOneBy({ id, userId });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');
    seller.isActive = false;
    await this.sellerRepo.save(seller);
    return { success: true };
  }

  // ── Payment Registration ────────────────────────────────────────────────

  @Get('payments')
  @MemberSession()
  @ApiOperation({ summary: '내 결제 수단 목록' })
  async getPayments(@Req() req: any) {
    const userId = this.getUserId(req);
    return this.paymentRepo.find({
      where: { userId, isActive: true },
      relations: ['usages'],
      order: { createdAt: 'DESC' },
    });
  }

  @Post('payments')
  @ApiOperation({ summary: '결제 수단 등록' })
  async registerPayment(
    @Req() req: any,
    @Body() body: RegisterPaymentDto,
  ) {
    if (!body?.sellerId) {
      throw new BadRequestException('판매자 계정을 선택해주세요.');
    }
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');

    return this.paymentService.registerCard(user, body);
  }

  @Patch('payments/:id')
  @MemberSession()
  @ApiOperation({ summary: '결제 수단 정보 수정' })
  async updatePayment(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: UpdatePaymentDto,
  ) {
    const userId = this.getUserId(req);
    const payment = await this.paymentRepo.findOneBy({ id, userId });
    if (!payment) throw new NotFoundException('결제 수단을 찾을 수 없습니다.');

    if (typeof body.cardName === 'string') payment.cardName = body.cardName;
    if (typeof body.memo === 'string') payment.memo = body.memo.trim() || null;
    return this.paymentRepo.save(payment);
  }

  @Delete('payments/:id')
  @MemberSession()
  @ApiOperation({ summary: '결제 수단 삭제' })
  async deletePayment(@Req() req: any, @Param('id') id: string) {
    const userId = this.getUserId(req);
    const payment = await this.paymentRepo.findOneBy({ id, userId });
    if (!payment) throw new NotFoundException('결제 수단을 찾을 수 없습니다.');

    // 🔴 사용 중인 카드는 삭제를 거부한다.
    const usages = await this.usageRepo.find({ where: { paymentMethodId: id } });
    if (usages.length > 0) {
      const labels = usages.map((u) => u.label).join(', ');
      throw new BadRequestException(
        `이 카드는 현재 [${labels}] 정기 결제에 사용 중이므로 삭제할 수 없습니다. 해당 서비스에서 결제 카드를 변경하거나 구독을 해지한 후 삭제해 주세요.`,
      );
    }

    // payapp에서도 삭제 처리
    await this.paymentService.deleteCard(payment);

    payment.isActive = false;
    await this.paymentRepo.save(payment);
    return { success: true };
  }

  // ── Payment Transactions ────────────────────────────────────────────────

  @Get('payments/transactions')
  @MemberSession()
  @ApiOperation({ summary: '내 결제 내역 조회' })
  @ApiQuery({
    name: 'externalOrderId',
    required: false,
    description: '호출 서비스측 주문번호로 필터',
  })
  async getTransactions(
    @Req() req: any,
    @Query('externalOrderId') externalOrderId?: string,
  ) {
    const userId = this.getUserId(req);
    return this.paymentService.listTransactions(userId, externalOrderId);
  }

  @Post('payments/charge')
  @ApiOperation({ summary: '등록된 카드로 결제' })
  async chargeCard(
    @Req() req: any,
    @Body() body: ChargeCardDto,
  ) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    if (!body?.paymentMethodId || !body?.sellerId || !body?.goodName) {
      throw new BadRequestException('필수 항목이 누락되었습니다.');
    }
    return this.paymentService.chargeCard(user, {
      ...body,
      feedbackBaseUrl: resolveApiBaseUrl(req),
    });
  }

  @Post('payments/request')
  @ApiOperation({
    summary: 'PayApp 결제창 요청 (일회성 결제)',
    description:
      '돌려주는 `payUrl` 로 고객을 보내면 PayApp 결제창이 열려요. ' +
      '카드 정보는 PayApp 이 직접 받으므로 호출 서비스가 만지지 않아요.\n\n' +
      '🔴 응답이 «결제됨»을 뜻하지 않습니다. 결제 완료는 PayApp 웹훅으로 확정되니, ' +
      '`GET /profile/payments/transactions?externalOrderId=...` 로 확인하세요.',
  })
  @ApiBody({ type: RequestPaymentDto })
  @ApiOkResponse({ type: RequestPaymentResponseDto })
  async requestPayment(@Req() req: any, @Body() body: RequestPaymentDto) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    if (!body?.sellerId || !body?.goodName || !body?.amount) {
      throw new BadRequestException('필수 항목이 누락되었습니다.');
    }
    return this.paymentService.requestPayment(user, {
      ...body,
      feedbackBaseUrl: resolveApiBaseUrl(req),
    });
  }

  @Post('payments/transactions/:id/cancel')
  @ApiOperation({ summary: '결제 취소 (부분/전체)' })
  async cancelTransaction(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: CancelTransactionDto,
  ) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    return this.paymentService.cancelTransaction(user, id, body || {});
  }

  // ── Cash Receipts ───────────────────────────────────────────────────────

  @Get('cash-receipts')
  @ApiOperation({ summary: '내 현금영수증 목록' })
  async getCashReceipts(@Req() req: any) {
    const userId = this.getUserId(req);
    return this.paymentService.listCashReceipts(userId);
  }

  @Post('cash-receipts')
  @ApiOperation({ summary: '현금영수증 발급' })
  async issueCashReceipt(
    @Req() req: any,
    @Body() body: IssueCashReceiptDto,
  ) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    if (
      !body?.sellerId ||
      !body?.type ||
      !body?.buyerName ||
      !body?.idInfo ||
      !body?.goodName ||
      !body?.amount
    ) {
      throw new BadRequestException('필수 항목이 누락되었습니다.');
    }
    return this.paymentService.issueCashReceipt(user, {
      ...body,
      feedbackBaseUrl: resolveApiBaseUrl(req),
    });
  }

  @Post('cash-receipts/:id/cancel')
  @ApiOperation({ summary: '현금영수증 취소' })
  async cancelCashReceipt(@Req() req: any, @Param('id') id: string) {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    return this.paymentService.cancelCashReceipt(user, id);
  }

  // ── Stripe (MoR) ──────────────────────────────────────────────────────────

  private async requireUser(req: any): Promise<User> {
    const userId = this.getUserId(req);
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException('사용자를 찾을 수 없습니다.');
    return user;
  }

  @Post('stripe/setup-intent')
  @MemberSession()
  @ApiOperation({ summary: 'Stripe 카드 저장용 SetupIntent 발급' })
  async createStripeSetupIntent(@Req() req: any) {
    const user = await this.requireUser(req);
    return this.stripeService.createSetupIntent(user);
  }

  @Post('stripe/payment-methods')
  @MemberSession()
  @ApiOperation({ summary: 'Stripe 카드 저장 확정(SetupIntent 확정 직후)' })
  async registerStripeCard(
    @Req() req: any,
    @Body() body: RegisterStripeCardDto,
  ) {
    const user = await this.requireUser(req);
    if (!body?.setupIntentId) {
      throw new BadRequestException('setupIntentId가 필요합니다.');
    }
    return this.stripeService.registerSavedCard(user, body.setupIntentId);
  }

  @Post('stripe/payment-intent')
  @ApiOperation({ summary: 'Stripe 일회성 결제용 PaymentIntent 발급' })
  async createStripePaymentIntent(
    @Req() req: any,
    @Body() body: CreateStripePaymentIntentDto,
  ) {
    const user = await this.requireUser(req);
    if (!body?.amount || !body?.goodName) {
      throw new BadRequestException('필수 항목이 누락되었습니다.');
    }
    return this.stripeService.createPaymentIntent(user, body);
  }

  @Post('stripe/charge')
  @ApiOperation({ summary: 'Stripe 저장 카드로 빌링 결제(off_session)' })
  async chargeStripe(
    @Req() req: any,
    @Body() body: ChargeStripeDto,
  ) {
    const user = await this.requireUser(req);
    if (!body?.paymentMethodId || !body?.amount || !body?.goodName) {
      throw new BadRequestException('필수 항목이 누락되었습니다.');
    }
    return this.stripeService.chargeSavedCard(user, body);
  }

  @Post('stripe/transactions/:id/refund')
  @ApiOperation({ summary: 'Stripe 결제 환불(부분/전체)' })
  async refundStripe(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: RefundStripeDto,
  ) {
    const user = await this.requireUser(req);
    return this.stripeService.refundTransaction(user, id, body || {});
  }
}
