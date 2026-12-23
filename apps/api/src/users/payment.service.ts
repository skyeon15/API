import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PaymentMethod } from './entities/payment-method.entity.js';
import { PayappSeller } from './entities/payapp-seller.entity.js';
import {
  PaymentProvider,
  PaymentTransaction,
  PaymentTransactionStatus,
} from './entities/payment-transaction.entity.js';
import {
  CashReceipt,
  CashReceiptStatus,
  CashReceiptType,
} from './entities/cash-receipt.entity.js';
import { User } from './entities/user.entity.js';
import { firstValueFrom } from 'rxjs';
import * as qs from 'querystring';
import { generateOrderId } from '../common/utils/id.util.js';
import { secretEquals } from '../common/utils/secret.util.js';
import { approvedPayappMetadata, mergePaymentMetadata, payappPaymentMetadata } from './payment-metadata.js';

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  private readonly PAYAPP_API_URL = 'https://api.payapp.kr/oapi/apiLoad.html';

  constructor(
    private readonly httpService: HttpService,
    @InjectRepository(PaymentMethod)
    private readonly paymentRepo: Repository<PaymentMethod>,
    @InjectRepository(PayappSeller)
    private readonly sellerRepo: Repository<PayappSeller>,
    @InjectRepository(PaymentTransaction)
    private readonly txRepo: Repository<PaymentTransaction>,
    @InjectRepository(CashReceipt)
    private readonly receiptRepo: Repository<CashReceipt>,
  ) {}

  private async callPayapp(postData: Record<string, any>) {
    const response = await firstValueFrom(
      this.httpService.post(this.PAYAPP_API_URL, qs.stringify(postData), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }),
    );
    return qs.parse(response.data) as Record<string, any>;
  }

  // baseUrl(공개 API 베이스 URL, 예: https://host/api)이 주어지면 우선 사용하고,
  // 없으면 환경변수로 폴백한다. 외부 진입점은 web(:10150)이고 /api/* 만 내부 API로
  // 리버스프록시되므로(next.config rewrites), 공개 콜백 URL은 반드시 /api 를 포함해야 한다.
  // → 호출부에서 resolveApiBaseUrl(req)로 /api 가 포함된 베이스를 넘긴다.
  private getWebhookUrl(baseUrl?: string): string | null {
    const base = baseUrl || process.env.API_PUBLIC_URL;
    if (!base) return null;
    return `${base.replace(/\/+$/, '')}/webhooks/payapp`;
  }

  async registerSeller(
    user: User,
    data: {
      sellerId: string;
      sellerPwd: string;
      sellerName: string;
      email: string;
      phone: string;
      usertype: '1' | '2'; // 1: 개인, 2: 사업자
      bizkind: string;
      memo?: string;
      // 사업자일 경우 필수
      compregno?: string;
      compname?: string;
      biztype1?: string;
      biztype2?: string;
      ceo_nm?: string;
      // 정산은행 정보 (선택) — 우리 표준 필드명, PayApp 전송 시 매핑
      bankName?: string;
      bankAccountNo?: string;
      bankHolder?: string;
    },
  ) {
    const resellerid =
      process.env.API_PAYAPP_RESELLERID || process.env.API_PAYAPP_USERID;

    if (!resellerid) {
      throw new BadRequestException(
        '리셀러 아이디 설정이 완료되지 않았습니다.',
      );
    }

    const postData: any = {
      cmd: 'sellerRegist',
      userid: data.sellerId,
      userpwd: data.sellerPwd,
      sellername: data.sellerName,
      phone: data.phone.replace(/\D/g, ''),
      email: data.email,
      usertype: data.usertype,
      bizkind: data.bizkind,
      resellerid: resellerid,
      join_type: '4', // 할인 가입
      seller_type: 'seller',
    };

    if (data.usertype === '2') {
      postData.compregno = data.compregno?.replace(/\D/g, '');
      postData.compname = data.compname;
      postData.biztype1 = data.biztype1;
      postData.biztype2 = data.biztype2;
      postData.ceo_nm = data.ceo_nm;
    } else {
      postData.username = data.sellerName;
    }

    // 정산은행 정보 (선택) — 개인/사업자 공통, 값이 있을 때만 PayApp 파라미터로 매핑
    if (data.bankName) postData.compbank = data.bankName;
    if (data.bankAccountNo)
      postData.compbanknum = data.bankAccountNo.replace(/\D/g, '');
    if (data.bankHolder) postData.compbankname = data.bankHolder;

    const maskedPostData = {
      ...postData,
      userpwd: '********',
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.PAYAPP_API_URL, qs.stringify(postData), {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }),
      );

      const result = qs.parse(response.data) as any;

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage || '판매자 가입에 실패했습니다.',
        );
      }

      const seller = this.sellerRepo.create({
        userId: user.id,
        sellerId: result.userid,
        linkKey: result.linkkey,
        linkVal: result.linkval,
        memo: data.memo,
        isActive: true,
      });

      return await this.sellerRepo.save(seller);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  async checkSellerId(sellerId: string) {
    const resellerid =
      process.env.API_PAYAPP_RESELLERID || process.env.API_PAYAPP_USERID;

    if (!resellerid) {
      throw new BadRequestException(
        '리셀러 아이디 설정이 완료되지 않았습니다.',
      );
    }

    const postData = {
      cmd: 'useridCheck',
      userid: sellerId,
      resellerid: resellerid,
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.PAYAPP_API_URL, qs.stringify(postData), {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }),
      );

      const result = qs.parse(response.data) as any;

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage ||
            '이미 사용 중이거나 사용할 수 없는 아이디입니다.',
        );
      }

      return { success: true, message: '사용 가능한 아이디입니다.' };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  async registerCard(
    user: User,
    cardInfo: {
      sellerId: string;
      cardNo: string;
      expMonth: string;
      expYear: string;
      cardPw: string;
      buyerAuthNo: string;
      memo?: string;
    },
  ) {
    // 빌링키는 판매자 계정에 귀속된다. 카드는 선택한 판매자의 계정으로 등록한다.
    // 🔴 여기는 «내가 소유한 판매자 계정»에만 등록하는 길이다. 연동 서비스의 고객 카드를
    //    그 서비스의 판매자에 다는 길은 `registerCardOnSeller`(sso-payment.controller) 다.
    const seller = await this.sellerRepo.findOneBy({
      id: cardInfo.sellerId,
      userId: user.id,
      isActive: true,
    });
    if (!seller) {
      throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');
    }
    return this.registerCardOnSeller(user, seller, cardInfo);
  }

  /**
   * 빌링키 발급 본체 — 판매자 계정을 **이미 정해서** 넘긴다.
   *
   * 판매자를 고르는 규칙이 둘로 갈려서 뽑아냈다.
   *   · 내 카드를 내 판매자에 (`registerCard`) — 소유자 검사
   *   · 고객 카드를 서비스의 판매자에 (SSO) — `oauth_clients.payappSellerId`
   * 소유권 검사는 **부르는 쪽 몫**이다. 여기서는 검사하지 않는다.
   */
  async registerCardOnSeller(
    user: User,
    seller: PayappSeller,
    cardInfo: {
      cardNo: string;
      expMonth: string;
      expYear: string;
      cardPw: string;
      buyerAuthNo: string;
      memo?: string;
    },
  ) {
    const userid = seller.sellerId;
    const linkkey = seller.linkKey;

    const postData = {
      cmd: 'billRegist',
      userid,
      linkkey,
      cardNo: cardInfo.cardNo.replace(/\D/g, ''),
      expMonth: cardInfo.expMonth,
      expYear: cardInfo.expYear,
      cardPw: cardInfo.cardPw,
      buyerAuthNo: cardInfo.buyerAuthNo,
      buyerPhone: user.phone,
      buyerName: user.name,
      buyerId: `api.${user.id}`,
    };

    const maskedPostData = {
      ...postData,
      cardNo: '********',
      cardPw: '****',
      buyerAuthNo: '********',
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.PAYAPP_API_URL, qs.stringify(postData), {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }),
      );

      // payapp returns data in querystring format as a string
      const result = qs.parse(response.data) as any;

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage || '카드 등록에 실패했습니다.',
        );
      }

      // 실제 응답 필드명(소문자)을 우선 사용하고, 대괄호[] 제거
      const rawCardName = result.cardname || result.cardName || '카드';
      const cleanCardName = rawCardName.replace(/[\[\]]/g, '');

      const payment = this.paymentRepo.create({
        userId: user.id,
        sellerId: seller.id,
        cardNo:
          result.cardno ||
          result.cardNum ||
          cardInfo.cardNo.slice(0, 4) + '********' + cardInfo.cardNo.slice(-4),
        cardName: cleanCardName,
        merchantId: seller.sellerId,
        billingKey: result.encBill,
        isActive: true,
        memo: cardInfo.memo?.trim() || null,
      });

      return await this.sellerRepo.manager.save(payment);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  async deleteCard(payment: PaymentMethod) {
    const userid = process.env.API_PAYAPP_USERID;
    const linkkey = process.env.API_PAYAPP_LINKKEY;

    if (!userid || !linkkey) {
      throw new BadRequestException('결제 시스템 설정이 완료되지 않았습니다.');
    }

    const postData = {
      cmd: 'billDelete',
      userid,
      linkkey,
      encBill: payment.billingKey,
    };

    try {
      const response = await firstValueFrom(
        this.httpService.post(this.PAYAPP_API_URL, qs.stringify(postData), {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }),
      );

      const result = qs.parse(response.data) as any;

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage || 'payapp에서 카드 삭제에 실패했습니다.',
        );
      }

      return true;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  // ── 등록된 카드로 결제 (billPay) ───────────────────────────────────────────
  async chargeCard(
    user: User,
    data: {
      paymentMethodId: string;
      sellerId: string;
      goodName: string;
      amount: number;
      buyerName?: string;
      buyerPhone?: string;
      memo?: string;
      feedbackUrl?: string;
      feedbackBaseUrl?: string;
    },
  ) {
    const paymentMethod = await this.paymentRepo.findOneBy({
      id: data.paymentMethodId,
      userId: user.id,
      isActive: true,
    });
    if (!paymentMethod) {
      throw new NotFoundException('등록된 결제 수단을 찾을 수 없습니다.');
    }

    // 빌링키는 카드 등록 시 귀속된 판매자 계정으로만 결제할 수 있다.
    const seller = await this.sellerRepo.findOneBy({
      id: paymentMethod.sellerId ?? data.sellerId,
      userId: user.id,
      isActive: true,
    });
    if (!seller) {
      throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');
    }
    return this.chargeCardOnSeller(user, paymentMethod, seller, data);
  }

  /**
   * 등록 카드로 청구하는 본체 — 카드와 판매자를 **이미 찾아서** 넘긴다.
   * `registerCardOnSeller` 와 같은 이유로 갈랐다(판매자를 고르는 규칙이 둘이다).
   */
  async chargeCardOnSeller(
    user: User,
    paymentMethod: PaymentMethod,
    seller: PayappSeller,
    data: {
      goodName: string;
      amount: number;
      /** 부르는 서비스의 주문번호. 대사는 이 값으로 한다 */
      externalOrderId?: string;
      buyerName?: string;
      buyerPhone?: string;
      memo?: string;
      feedbackUrl?: string;
      feedbackBaseUrl?: string;
    },
  ) {
    if (!data.amount || data.amount <= 0) {
      throw new BadRequestException('결제 금액이 유효하지 않습니다.');
    }

    const orderId = generateOrderId();
    const tx = this.txRepo.create({
      userId: user.id,
      paymentMethodId: paymentMethod.id,
      sellerId: seller.id,
      orderId,
      goodName: data.goodName,
      amount: data.amount,
      cancelledAmount: 0,
      buyerName: data.buyerName || user.name,
      buyerPhone: data.buyerPhone || user.phone,
      payMethod: 'billing',
      status: PaymentTransactionStatus.PENDING,
      externalOrderId: data.externalOrderId ?? null,
      memo: data.memo,
    });
    await this.txRepo.save(tx);

    // billPay는 userid + encBill로 인증한다. linkkey를 함께 보내면 errno 20020이 발생한다.
    const postData: Record<string, any> = {
      cmd: 'billPay',
      userid: seller.sellerId,
      goodname: data.goodName,
      price: String(data.amount),
      recvphone: (data.buyerPhone || user.phone || '').replace(/\D/g, ''),
      buyername: data.buyerName || user.name || '',
      encBill: paymentMethod.billingKey,
      var1: orderId,
    };
    const feedbackUrl =
      data.feedbackUrl || this.getWebhookUrl(data.feedbackBaseUrl);
    if (feedbackUrl) postData.feedbackurl = feedbackUrl;

    try {
      const result = await this.callPayapp(postData);
      tx.rawResponse = result;

      if (result.state !== '1') {
        tx.status = PaymentTransactionStatus.FAILED;
        await this.txRepo.save(tx);

        // PayApp 에러 메시지는 generic("요청내용에 오류가 있습니다")인 경우가 많아
        // 그대로 노출하면 원인 파악이 어렵다. errno를 함께 노출한다.
        const errno = String(result.errno ?? '');
        const baseMsg = result.errorMessage || '결제에 실패했습니다.';
        // errno 20020은 빌링키가 유효한 등록키로 인식되지 않을 때도 발생한다.
        // 단정하지 않고 가능성만 덧붙인다(금액·상품명 등 다른 파라미터 문제일 수도 있음).
        const hint =
          errno === '20020'
            ? ' (등록된 카드의 빌링키가 만료·무효되었을 수 있습니다. 카드를 다시 등록해 보세요.)'
            : '';
        throw new BadRequestException(
          `${baseMsg}${hint}${errno ? ` [PayApp errno: ${errno}]` : ''}`,
        );
      }

      tx.mulNo = (result.mul_no as string) || null;
      // PayApp billPay 영수증 URL은 응답의 CSTURL(고객 결제내역 확인 URL)로 내려온다.
      // 대소문자/필드명 차이를 방어적으로 수집한다.
      tx.receiptUrl =
        (result.CSTURL as string) ||
        (result.csturl as string) ||
        (result.payurl as string) ||
        (result.pay_url as string) ||
        tx.receiptUrl ||
        null;
      tx.status = PaymentTransactionStatus.PAID;
      tx.paidAt = new Date();
      tx.actualPaymentMethod = {
        type: 'CARD',
        ...(paymentMethod.cardName?.trim() && { cardName: paymentMethod.cardName.trim().slice(0, 80) }),
      };
      return await this.txRepo.save(tx);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      tx.status = PaymentTransactionStatus.FAILED;
      tx.rawResponse = { error: error.message };
      await this.txRepo.save(tx);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  // ── 결제 취소 (paycancel, 부분취소 지원) ───────────────────────────────────
  /**
   * PayApp 결제창 요청 (일회성 결제).
   *
   * `chargeCard` 는 **저장해 둔 카드**로 청구하는 것이라 카드번호를 먼저 받아야 한다.
   * 처음 사는 고객에게 그걸 시키면 카드번호가 연동 서비스의 서버를 지나게 되어
   * PCI 범위가 그쪽으로 넘어간다. 결제창은 PayApp 이 직접 띄우므로 그럴 일이 없다.
   *
   * 서비스 API 키로 부르는 것이 정상이다 — 카드를 저장하지 않으므로
   * 「서비스 키로 최종 사용자 카드 대행」 금지에 걸리지 않고, 거래가 서비스 계정으로
   * 귀속돼 정산 집계가 자동으로 맞는다(중앙집중 수납 모델).
   *
   * 결제 완료는 여기서 정하지 않는다. PayApp 이 `feedbackurl` 로 알려 주고
   * `handlePayappWebhook` 이 `var1`(주문번호)로 이 거래를 찾아 PAID 로 바꾼다.
   */
  async requestPayment(
    user: User,
    data: {
      sellerId: string;
      goodName: string;
      amount: number;
      buyerName?: string;
      buyerPhone?: string;
      externalOrderId?: string;
      returnUrl?: string;
      feedbackUrl?: string;
      feedbackBaseUrl?: string;
      memo?: string;
    },
  ) {
    const seller = await this.sellerRepo.findOneBy({
      id: data.sellerId,
      userId: user.id,
      isActive: true,
    });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');

    if (!data.amount || data.amount <= 0) {
      throw new BadRequestException('결제 금액이 유효하지 않습니다.');
    }

    const orderId = generateOrderId();
    const tx = this.txRepo.create({
      userId: user.id,
      provider: PaymentProvider.PAYAPP,
      sellerId: seller.id,
      orderId,
      externalOrderId: data.externalOrderId || null,
      goodName: data.goodName,
      amount: data.amount,
      cancelledAmount: 0,
      buyerName: data.buyerName || user.name || '',
      buyerPhone: data.buyerPhone || user.phone || '',
      payMethod: 'payapp',
      status: PaymentTransactionStatus.PENDING,
      memo: data.memo,
    });
    await this.txRepo.save(tx);

    const postData: Record<string, any> = {
      cmd: 'payrequest',
      userid: seller.sellerId,
      linkkey: seller.linkKey,
      goodname: data.goodName,
      price: String(data.amount),
      recvphone: (data.buyerPhone || '').replace(/\D/g, ''),
      // 문자를 보내지 않는다 — 결제창은 우리가 바로 띄운다
      smsuse: 'n',
      // 배송지는 우리 주문서에서 이미 받았다. 결제창에서 또 묻지 않는다.
      reqaddr: '0',
      // 같은 요청이 두 번 들어와도 중복 결제되지 않게
      checkretry: 'y',
      // 웹훅이 이 값으로 거래를 찾는다(handlePayappWebhook)
      var1: orderId,
    };
    if (data.returnUrl) postData.returnurl = data.returnUrl;
    const feedbackUrl = data.feedbackUrl || this.getWebhookUrl(data.feedbackBaseUrl);
    if (feedbackUrl) postData.feedbackurl = feedbackUrl;

    try {
      const result = await this.callPayapp(postData);
      tx.rawResponse = result;

      if (result.state !== '1') {
        tx.status = PaymentTransactionStatus.FAILED;
        await this.txRepo.save(tx);
        const errno = String(result.errno ?? '');
        // 20020 은 대개 파라미터가 아니라 «판매자 계정이 결제 불가 상태»(심사 미완료)다
        const hint =
          errno === '20020'
            ? ' (판매자 계정이 결제 가능한 상태인지 PayApp 관리자에서 확인해 보세요.)'
            : '';
        throw new BadRequestException(
          `${result.errorMessage || '결제 요청에 실패했습니다.'}${hint}${errno ? ` [PayApp errno: ${errno}]` : ''}`,
        );
      }

      tx.mulNo = (result.mul_no as string) || null;
      const payUrl = (result.payurl as string) || (result.pay_url as string) || null;
      tx.receiptUrl = payUrl;
      await this.txRepo.save(tx);

      // 🔴 결제창 주소를 돌려줄 뿐 «결제됐다»가 아니다. 확정은 웹훅이 한다.
      return { payUrl, orderId, transactionId: tx.id, mulNo: tx.mulNo };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [payrequest]: ${error.message}`);
      tx.status = PaymentTransactionStatus.FAILED;
      tx.rawResponse = { error: error.message };
      await this.txRepo.save(tx);
      throw new BadRequestException('payapp 통신 중 오류가 발생했습니다: ' + error.message);
    }
  }

  async cancelTransaction(
    user: User,
    transactionId: string,
    data: { amount?: number; memo?: string },
  ) {
    const tx = await this.txRepo.findOneBy({
      id: transactionId,
      userId: user.id,
    });
    if (!tx) throw new NotFoundException('결제 내역을 찾을 수 없습니다.');
    if (!tx.mulNo) {
      throw new BadRequestException('취소 가능한 결제가 아닙니다.');
    }
    if (
      tx.status === PaymentTransactionStatus.CANCELLED ||
      tx.status === PaymentTransactionStatus.FAILED ||
      tx.status === PaymentTransactionStatus.PENDING
    ) {
      throw new BadRequestException('취소할 수 없는 상태입니다.');
    }

    const remaining = tx.amount - tx.cancelledAmount;
    const cancelAmount = data.amount ?? remaining;
    if (cancelAmount <= 0 || cancelAmount > remaining) {
      throw new BadRequestException('취소 금액이 유효하지 않습니다.');
    }
    const isPartial = cancelAmount < remaining;

    if (!tx.sellerId) {
      throw new BadRequestException('판매자 정보가 없는 결제입니다.');
    }
    const seller = await this.sellerRepo.findOneBy({ id: tx.sellerId });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');

    const postData: Record<string, any> = {
      cmd: 'paycancel',
      userid: seller.sellerId,
      linkkey: seller.linkKey,
      mul_no: tx.mulNo,
      cancelmemo: data.memo || '사용자 요청 취소',
      partcancel: isPartial ? '1' : '0',
    };
    if (isPartial) postData.cancelprice = String(cancelAmount);

    try {
      const result = await this.callPayapp(postData);

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage || '결제 취소에 실패했습니다.',
        );
      }

      tx.cancelledAmount = tx.cancelledAmount + cancelAmount;
      tx.status =
        tx.cancelledAmount >= tx.amount
          ? PaymentTransactionStatus.CANCELLED
          : PaymentTransactionStatus.PARTIAL_CANCELLED;
      tx.cancelledAt = new Date();
      tx.rawResponse = { ...(tx.rawResponse || {}), cancel: result };
      return await this.txRepo.save(tx);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  async listTransactions(userId: string, externalOrderId?: string) {
    return this.txRepo.find({
      where: externalOrderId ? { userId, externalOrderId } : { userId },
      order: { createdAt: 'DESC' },
    });
  }

  // ── 현금영수증 발급 (cashStRegist) ─────────────────────────────────────────
  async issueCashReceipt(
    user: User,
    data: {
      sellerId: string;
      type: CashReceiptType;
      buyerName: string;
      idInfo: string; // 휴대폰/사업자번호 (- 포함 가능)
      goodName: string;
      amount: number;
      transactionId?: string;
      feedbackBaseUrl?: string;
    },
  ) {
    const seller = await this.sellerRepo.findOneBy({
      id: data.sellerId,
      userId: user.id,
      isActive: true,
    });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');

    if (
      data.type !== CashReceiptType.INCOME_DEDUCTION &&
      data.type !== CashReceiptType.EXPENSE_PROOF
    ) {
      throw new BadRequestException('발급 용도가 유효하지 않습니다.');
    }

    const idInfo = (data.idInfo || '').replace(/\D/g, '');
    if (!idInfo) throw new BadRequestException('식별번호를 입력해주세요.');
    if (data.type === CashReceiptType.INCOME_DEDUCTION && idInfo.length !== 11) {
      throw new BadRequestException('휴대폰번호는 11자리여야 합니다.');
    }
    if (data.type === CashReceiptType.EXPENSE_PROOF && idInfo.length !== 10) {
      throw new BadRequestException('사업자등록번호는 10자리여야 합니다.');
    }
    if (!data.buyerName?.trim()) {
      throw new BadRequestException('구매자명을 입력해주세요.');
    }
    if (!data.amount || data.amount <= 0) {
      throw new BadRequestException('금액이 유효하지 않습니다.');
    }

    if (data.transactionId) {
      const tx = await this.txRepo.findOneBy({
        id: data.transactionId,
        userId: user.id,
      });
      if (!tx)
        throw new NotFoundException('연결할 결제 내역을 찾을 수 없습니다.');
    }

    const tax = Math.floor(data.amount / 11);
    const supply = data.amount - tax;
    const trCode = data.type === CashReceiptType.INCOME_DEDUCTION ? '0' : '1';

    const receipt = this.receiptRepo.create({
      userId: user.id,
      transactionId: data.transactionId || null,
      sellerId: seller.id,
      type: data.type,
      buyerName: data.buyerName.trim(),
      idInfo,
      goodName: data.goodName,
      amount: data.amount,
      supplyAmount: supply,
      taxAmount: tax,
      status: CashReceiptStatus.REQUEST,
    });
    await this.receiptRepo.save(receipt);

    const buyerPhone = (user.phone || '').replace(/\D/g, '');
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const tradTime =
      now.getFullYear().toString() +
      pad(now.getMonth() + 1) +
      pad(now.getDate()) +
      pad(now.getHours()) +
      pad(now.getMinutes()) +
      pad(now.getSeconds());

    const postData: Record<string, any> = {
      cmd: 'cashStRegist',
      userid: seller.sellerId,
      linkkey: seller.linkKey,
      good_name: data.goodName,
      buyr_name: data.buyerName.trim(),
      buyr_tel1: buyerPhone,
      buyr_mail: user.email || '',
      id_info: idInfo,
      trad_time: tradTime,
      tr_code: trCode,
      amt_tot: String(data.amount),
      amt_sup: String(supply),
      amt_svc: '',
      amt_tax: String(tax),
      corp_tax_type: 'TG01',
    };
    const cashFeedbackUrl = this.getWebhookUrl(data.feedbackBaseUrl);
    if (cashFeedbackUrl) postData.feedbackurl = cashFeedbackUrl;

    try {
      const result = await this.callPayapp(postData);
      receipt.rawResponse = result;

      if (result.state !== '1') {
        receipt.status = CashReceiptStatus.FAILED;
        await this.receiptRepo.save(receipt);
        throw new BadRequestException(
          result.errorMessage || '현금영수증 발행에 실패했습니다.',
        );
      }

      receipt.cashstno = (result.cashstno as string) || null;
      receipt.cashsturl = (result.cashsturl as string) || null;
      receipt.status = CashReceiptStatus.ISSUED;
      receipt.issuedAt = new Date();
      return await this.receiptRepo.save(receipt);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      receipt.status = CashReceiptStatus.FAILED;
      receipt.rawResponse = { error: error.message };
      await this.receiptRepo.save(receipt);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  // ── 현금영수증 취소 (cashStCancel) ─────────────────────────────────────────
  async cancelCashReceipt(user: User, receiptId: string) {
    const receipt = await this.receiptRepo.findOneBy({
      id: receiptId,
      userId: user.id,
    });
    if (!receipt)
      throw new NotFoundException('현금영수증을 찾을 수 없습니다.');
    if (receipt.status !== CashReceiptStatus.ISSUED) {
      throw new BadRequestException('취소할 수 없는 상태입니다.');
    }
    if (!receipt.cashstno) {
      throw new BadRequestException('현금영수증 번호가 없어 취소할 수 없습니다.');
    }

    const seller = await this.sellerRepo.findOneBy({ id: receipt.sellerId });
    if (!seller) throw new NotFoundException('판매자 계정을 찾을 수 없습니다.');

    const postData: Record<string, any> = {
      cmd: 'cashStCancel',
      userid: seller.sellerId,
      linkkey: seller.linkKey,
      cashstno: receipt.cashstno,
    };

    try {
      const result = await this.callPayapp(postData);

      if (result.state !== '1') {
        throw new BadRequestException(
          result.errorMessage || '현금영수증 취소에 실패했습니다.',
        );
      }

      receipt.status = CashReceiptStatus.CANCELLED;
      receipt.cancelledAt = new Date();
      receipt.rawResponse = {
        ...(receipt.rawResponse || {}),
        cancel: result,
      };
      return await this.receiptRepo.save(receipt);
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      this.logger.error(`Payapp API Error [${postData.cmd}]: ${error.message}`);
      throw new BadRequestException(
        'payapp 통신 중 오류가 발생했습니다: ' + error.message,
      );
    }
  }

  async listCashReceipts(userId: string) {
    return this.receiptRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  // ── PayApp 웹훅 처리 ──────────────────────────────────────────────────────
  /**
   * 알림이 이 거래에 대해 페이앱이 보낸 것인지 확인한다. 아니면 던진다(= 페이앱이 다시 보낸다).
   *
   * 🔴 알림 주소는 공개돼 있어 누구나 부를 수 있다. 판매자의 연동 KEY·VALUE 는 페이앱과 우리만 안다.
   *    결제 완료는 주문번호·거래번호·금액까지 전부 우리 기록과 같아야 받는다.
   */
  private async assertGenuinePayappNotice(tx: PaymentTransaction, body: Record<string, any>) {
    const reject = (reason: string): never => {
      this.logger.warn(`[PayApp Webhook] 거부(${reason}): orderId=${tx.orderId} pay_state=${body.pay_state}`);
      throw new ForbiddenException('페이앱 알림을 확인할 수 없습니다.');
    };

    const seller = tx.sellerId ? await this.sellerRepo.findOneBy({ id: tx.sellerId }) : null;
    if (
      !seller ||
      body.userid !== seller.sellerId ||
      !secretEquals(body.linkkey, seller.linkKey) ||
      !secretEquals(body.linkval, seller.linkVal)
    ) {
      reject('판매자 비밀값 불일치');
    }

    if (body.var1 && body.var1 !== tx.orderId) reject('주문번호 불일치');
    // 부분취소는 mul_no 가 취소 건의 번호이고 원거래 번호는 orig_mul_no 로 온다.
    // 저장카드 결제는 알림이 우리 저장보다 먼저 올 수 있어 mulNo 가 아직 비어 있을 수 있다.
    if (tx.mulNo && ![body.mul_no, body.orig_mul_no].includes(tx.mulNo)) reject('거래번호 불일치');
    if (body.pay_state === '4' && (!body.var1 || Number(body.price) !== tx.amount)) {
      reject('결제 완료 금액·주문번호 불일치');
    }
  }

  // 페이앱이 결제/취소 상태 변경 시 호출. mul_no + var1(orderId) 기반으로 트랜잭션 동기화.
  async handlePayappWebhook(body: Record<string, any>) {
    // 폼 전송이라 값은 전부 문자열이다. 배열·객체는 없는 값으로 본다(조회 조건에 그대로 들어간다).
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const mulNo = text(body.mul_no);
    const origMulNo = text(body.orig_mul_no);
    const orderId = text(body.var1);
    const payState = text(body.pay_state);
    this.logger.log(`[PayApp Webhook] received: mul_no=${mulNo} pay_state=${payState}`);

    if (!mulNo || !payState) {
      this.logger.warn('[PayApp Webhook] mul_no 또는 pay_state 누락');
      return { ok: true, skipped: true };
    }

    const tx = await this.txRepo.findOne({
      where: orderId ? { orderId } : { mulNo: origMulNo ?? mulNo },
    });
    if (!tx) {
      this.logger.warn(`[PayApp Webhook] tx not found: orderId=${orderId} mulNo=${mulNo}`);
      return { ok: true, skipped: true };
    }
    await this.assertGenuinePayappNotice(tx, body);

    // 멱등성: 동일 pay_state 이미 처리된 경우 skip
    const webhookLog = (tx.rawResponse?.webhooks as any[]) || [];
    const previousMetadata = tx.actualPaymentMethod;
    tx.actualPaymentMethod = mergePaymentMetadata(tx.actualPaymentMethod,
      approvedPayappMetadata(tx.rawResponse, tx.mulNo));
    if (payState === '4' && (!tx.mulNo || String(tx.mulNo) === String(mulNo)) && (!orderId || tx.orderId === orderId)) {
      tx.actualPaymentMethod = mergePaymentMetadata(tx.actualPaymentMethod, payappPaymentMetadata(body));
    }
    if (webhookLog.some((w) => w.pay_state === payState)) {
      // Repeated approvals can fill old/missing metadata without repeating state or refund changes.
      if (JSON.stringify(previousMetadata ?? null) !== JSON.stringify(tx.actualPaymentMethod)) {
        await this.txRepo.update(tx.id, { actualPaymentMethod: tx.actualPaymentMethod });
      }
      this.logger.log(`[PayApp Webhook] duplicate pay_state=${payState}, skip`);
      return { ok: true, skipped: true };
    }
    // 연동 비밀값은 저장하지 않는다 — rawResponse 는 거래 조회 응답에 그대로 나간다
    const { linkkey: _linkkey, linkval: _linkval, ...notice } = body;
    const newLog = [...webhookLog, { ...notice, receivedAt: new Date().toISOString() }];

    // pay_state 매핑 (참조 프로젝트 기준)
    //  4         결제완료
    //  8, 32     요청취소
    //  9, 64     승인취소
    //  70, 71    부분취소
    switch (payState) {
      case '4':
        tx.status = PaymentTransactionStatus.PAID;
        tx.mulNo = tx.mulNo || mulNo;
        if (!tx.paidAt) tx.paidAt = new Date();
        if (!tx.receiptUrl) {
          tx.receiptUrl =
            (body.CSTURL as string) ||
            (body.csturl as string) ||
            (body.payurl as string) ||
            (body.pay_url as string) ||
            null;
        }
        break;
      case '8':
      case '9':
      case '32':
      case '64':
        tx.status = PaymentTransactionStatus.CANCELLED;
        tx.cancelledAmount = tx.amount;
        if (!tx.cancelledAt) tx.cancelledAt = new Date();
        break;
      case '70':
      case '71': {
        const partialAmount = parseInt(String(body.cancelprice || body.price || '0'), 10);
        if (partialAmount > 0) {
          tx.cancelledAmount = Math.min(tx.amount, tx.cancelledAmount + partialAmount);
        }
        tx.status =
          tx.cancelledAmount >= tx.amount
            ? PaymentTransactionStatus.CANCELLED
            : PaymentTransactionStatus.PARTIAL_CANCELLED;
        if (!tx.cancelledAt) tx.cancelledAt = new Date();
        break;
      }
      default:
        this.logger.log(`[PayApp Webhook] 미처리 pay_state=${payState}`);
    }

    tx.rawResponse = { ...(tx.rawResponse || {}), webhooks: newLog };
    await this.txRepo.save(tx);
    return { ok: true };
  }
}
