import {
  Injectable,
  Logger,
  InternalServerErrorException,
  BadRequestException,
  HttpException,
} from '@nestjs/common';
import axios from 'axios';
import dayjs from 'dayjs';
import timezone from 'dayjs/plugin/timezone.js';
import utc from 'dayjs/plugin/utc.js';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';

dayjs.extend(utc);
dayjs.extend(timezone);
dayjs.extend(customParseFormat);

const BASE_URL = 'https://kakaoapi.aligo.in/akv10';
// 문자(SMS)는 알림톡과 다른 호스트/파라미터 규격을 사용한다.
const SMS_URL = 'https://apis.aligo.in/send/';

@Injectable()
export class AligoProvider {
  private readonly logger = new Logger(AligoProvider.name);

  private get credentials() {
    return {
      apikey: process.env.API_ALIGO_API_KEY,
      userid: process.env.API_ALIGO_USER_ID,
    };
  }

  private async post<T = any>(
    path: string,
    params: Record<string, any> = {},
  ): Promise<T> {
    const combinedParams = {
      ...this.credentials,
      ...params,
    };

    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(combinedParams)) {
      if (value !== undefined && value !== null)
        form.append(key, String(value));
    }

    try {
      const { data } = await axios.post<T>(`${BASE_URL}${path}`, form, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });

      // 알리고 API 내의 응답 코드 검증 (0이 성공, 문자열 "0"도 허용)
      if (
        data &&
        (data as any).code !== undefined &&
        String((data as any).code) !== '0'
      ) {
        throw new BadRequestException(
          (data as any).message || '요청 처리 중 오류가 발생했습니다.',
        );
      }

      return data;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(`Aligo API 통신 오류 [${path}]: ${error.message}`);
      throw new InternalServerErrorException(
        '외부 서비스와의 통신 중 오류가 발생했습니다.',
      );
    }
  }

  /**
   * Date 객체를 알리고 규격(KST YYYYMMDDHHMMSS)으로 변환합니다.
   */
  private toAligoDateFormat(date: Date): string {
    // mm(분)과 ss(초)는 소문자여야 14자리 숫자가 정상적으로 생성됩니다.
    return dayjs(date).tz('Asia/Seoul').format('YYYYMMDDHHmmss');
  }

  /**
   * 알리고 날짜 문자열(KST YYYY-MM-DD HH:mm:ss)을 Date 객체로 변환합니다.
   */
  private parseAligoDate(str: string | null | undefined): Date | null {
    if (!str || str === '0000-00-00 00:00:00') return null;
    const d = dayjs.tz(str, 'YYYY-MM-DD HH:mm:ss', 'Asia/Seoul');
    return d.isValid() ? d.toDate() : null;
  }

  async send(params: {
    senderKey: string;
    templateCode: string;
    receiverPhone: string;
    content: string;
    title?: string;
    subtitle?: string;
    buttons?: Record<string, any>[];
    scheduledAt?: Date | string; // Date 객체 또는 YYYYMMDDHHMMSS 문자열
  }) {
    const payload: Record<string, any> = {
      sender: process.env.API_ALIGO_SENDER || '07041383114',
      senderkey: params.senderKey,
      tpl_code: params.templateCode,
      receiver_1: params.receiverPhone.replace(/-/g, ''),
      message_1: params.content,
      failover: process.env.API_ALIGO_FAILOVER === 'N' ? 'N' : 'Y',
    };

    // 템플릿 정보 매핑 (상단 헤더: subject_1, 강조 제목: emtitle_1)
    // 현재 DB의 title이 강조 제목(tpl_title), subtitle이 헤더(tpl_subtitle)로 동기화되어 있음
    if (params.subtitle) {
      payload.subject_1 = params.subtitle;
    }
    
    if (params.title) {
      payload.emtitle_1 = params.title;
      // 대체발송(LMS) 제목은 강조제목이 있다면 이를 우선 사용
      payload.fsubject_1 = params.title;
    } else if (!payload.fsubject_1) {
      payload.fsubject_1 = '[알림톡]';
    }

    // 대체발송 본문 구성 (버튼 URL 포함)
    let fmessage = params.content;

    // 제목/부제목이 있다면 대체발송 본문 상단에 추가 (시각적 일관성)
    if (params.title || params.subtitle) {
      const header = [params.title, params.subtitle].filter(Boolean).join('\n');
      fmessage = `${header}\n\n${fmessage}`;
    }

    if (params.buttons && params.buttons.length > 0) {
      const buttonLinks = params.buttons
        .filter((btn) => btn.linkMo || btn.linkPc || btn.linkM || btn.linkP)
        .map((btn) => `- ${btn.name}: ${btn.linkMo || btn.linkPc || btn.linkM || btn.linkP}`)
        .join('\n');
      if (buttonLinks) {
        fmessage += `\n\n${buttonLinks}`;
      }
      
      // 알림톡 버튼 JSON 구성 (linkMo, linkPc 필드 규격 준수)
      payload.button_1 = JSON.stringify({
        button: params.buttons.map((btn) => {
          const { linkM, linkP, link_mobile, link_pc, ...rest } = btn;
          return {
            ...rest,
            linkMo: btn.linkMo || linkM || link_mobile,
            linkPc: btn.linkPc || linkP || link_pc,
          };
        }),
      });
    }

    payload.fmessage_1 = fmessage;
    if (params.scheduledAt) {
      payload.senddate = params.scheduledAt instanceof Date
        ? this.toAligoDateFormat(params.scheduledAt)
        : params.scheduledAt;
    }

    return this.post('/alimtalk/send/', payload);
  }

  /**
   * 템플릿 없이 문자(SMS/LMS)로 발송합니다. 인증번호 등 즉시성 메시지에 사용합니다.
   * 알림톡과 달리 apis.aligo.in 호스트와 key/user_id 파라미터명을 씁니다.
   */
  async sendSms(params: {
    receiverPhone: string;
    message: string;
    title?: string;
    type?: 'SMS' | 'LMS'; // 비우면 알리고가 길이로 정한다
  }) {
    const form = new URLSearchParams();
    form.append('key', process.env.API_ALIGO_API_KEY ?? '');
    form.append('user_id', process.env.API_ALIGO_USER_ID ?? '');
    form.append('sender', process.env.API_ALIGO_SENDER || '07041383114');
    form.append('receiver', params.receiverPhone.replace(/-/g, ''));
    form.append('msg', params.message);
    if (params.title) form.append('title', params.title);
    if (params.type) form.append('msg_type', params.type);

    let data: any;
    try {
      ({ data } = await axios.post(SMS_URL, form, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 10_000,
        // 인증번호와 수신 번호가 들어 있어 본문을 로그에 남기지 않는다(axios-logger)
        sensitiveBody: true,
      } as any));
    } catch (error) {
      this.logger.error(`Aligo SMS 통신 오류: ${error.message}`);
      throw new InternalServerErrorException(
        '문자 발송 중 오류가 발생했습니다.',
      );
    }

    // 알리고 SMS는 result_code가 양수일 때 성공, 음수면 실패 사유가 message에 담긴다.
    // 모르는 모양의 응답(점검 페이지 등)도 실패로 본다.
    if (!(Number(data?.result_code) > 0)) {
      this.logger.error(
        `Aligo SMS 발송 실패 [${data?.result_code}]: ${data?.message}`,
      );
      throw new BadRequestException(
        data?.message || '문자 발송에 실패했습니다.',
      );
    }

    return data;
  }

  async cancel(mid: string) {
    return this.post('/cancel/', { mid });
  }

  async getTemplates(senderKey?: string) {
    const res = await this.post<any>(
      '/template/list/',
      senderKey ? { senderkey: senderKey } : {},
    );
    const raw: any[] = res.list ?? res.data ?? [];
    return {
      ...res,
      list: raw.map((t) => {
        const title = t.templtTitle ?? t.tpl_title ?? null;
        const subtitle = t.templtSubtitle ?? t.tpl_subtitle ?? null;
        const tplExtra = t.templtExtra ?? t.tpl_extra ?? null;
        const tplAdvert = t.templtAd ?? t.templtAdvert ?? t.tpl_advert ?? null;
        const tplType = t.templateEmType ?? t.tpl_type ?? 'BA';
        
        const imageUrl = t.templtImageUrl ?? t.templtImageName ?? null;
        const type = imageUrl ? 'IM' : title ? 'EX' : 'BA';
        
        return {
          code: t.templtCode ?? t.tpl_code,
          name: t.templtName ?? t.tpl_name,
          content: t.templtContent ?? t.tpl_content,
          title,
          subtitle,
          tplExtra,
          tplAdvert,
          tplType,
          type, // This is BA/EX/IM string
          inspStatus: t.inspStatus ?? t.tpl_status ?? null,
          buttons: t.buttons ?? null,
          createdAt: t.cdate ?? null,
        };
      }),
    };
  }

  async getHistoryDetail(mid: string) {
    const res = await this.post<any>('/history/detail/', { mid });
    const detail = res.list?.[0] ?? res.data?.[0];

    // 1. 취소 (Cancelled): API 호출은 성공했으나 메시지 정보가 없음
    if (!detail) {
      return {
        mid: mid,
        resultCode: 'CANCELLED',
        resultMessage: '취소됨(데이터 없음)',
        sentAt: null,
        isCompleted: true,
      };
    }

    // 2. 예약/대기 (Pending): 결과 값(rslt, rslt_message)이 모두 비어있는 경우
    if (!detail.rslt && !detail.rslt_message) {
      return {
        mid: detail.msgid,
        resultCode: 'PENDING',
        resultMessage: '예약중/대기중',
        sentAt: this.parseAligoDate(detail.sentdate),
        isCompleted: false,
      };
    }

    // 3. 성공 (Success): 결과 메시지가 "성공"인 경우
    if (detail.rslt_message === '성공') {
      return {
        mid: detail.msgid,
        resultCode: 'SUCCESS',
        resultMessage: '성공',
        sentAt: this.parseAligoDate(detail.sentdate),
        isCompleted: true,
      };
    }

    // 4. 실패 (Failure): 그 외 (성공이 아니면서 비어있지도 않음)
    return {
      mid: detail.msgid,
      resultCode: detail.rslt || 'FAILURE',
      resultMessage: detail.rslt_message || '실패',
      sentAt: this.parseAligoDate(detail.sentdate),
      isCompleted: true,
    };
  }

  async getCategories() {
    return this.post('/category/');
  }

  async listChannels() {
    const res = await this.post<any>('/profile/list/');
    const raw: any[] = res.list ?? res.data ?? [];
    return {
      ...res,
      list: raw.map((c) => ({
        senderKey: c.senderKey ?? c.senderkey,
        plusId: c.uuid ?? c.plusid ?? c.plus_id,
        name: c.name,
        categoryCode: c.catCode ?? c.categorycode ?? c.category_code,
        status: c.status,
      })),
    };
  }

  async requestChannelAuth(plusId: string, phone: string) {
    return this.post('/profile/auth/', {
      plusid: plusId,
      phonenumber: phone.replace(/-/g, ''),
    });
  }

  async addChannel(params: {
    plusId: string;
    authNum: string;
    phone: string;
    categoryCode: string;
  }) {
    const res = await this.post<any>('/profile/add/', {
      plusid: params.plusId,
      authnum: params.authNum,
      phonenumber: params.phone.replace(/-/g, ''),
      categorycode: params.categoryCode,
    });
    this.logger.log(`addChannel raw response: ${JSON.stringify(res)}`);
    // 알리고 응답에서 senderKey를 다양한 필드명으로 탐색하여 정규화
    const senderKey =
      res.senderKey ??
      res.senderkey ??
      res.info?.senderKey ??
      res.info?.senderkey ??
      res.data?.senderKey ??
      res.data?.senderkey ??
      null;
    return { ...res, senderKey };
  }

  async addTemplate(params: {
    senderKey: string;
    name: string;
    content: string;
    type: string;
    tpl_type?: string;
    tpl_advert?: string;
    tpl_extra?: string;
    title?: string;
    subtitle?: string;
    buttons?: Record<string, any>[];
  }) {
    const typeMap: Record<string, string> = {
      기본형: 'BA',
      강조표기형: 'EX',
      이미지형: 'IM',
    };
    const payload: Record<string, any> = {
      senderkey: params.senderKey,
      tpl_name: params.name,
      tpl_content: params.content,
      tpl_type: params.tpl_type || typeMap[params.type] || 'BA',
    };
    if (params.title) payload.tpl_title = params.title;
    if (params.subtitle) payload.tpl_subtitle = params.subtitle;
    if (params.tpl_advert) payload.tpl_advert = params.tpl_advert;
    if (params.tpl_extra) payload.tpl_extra = params.tpl_extra;
    
    if (params.buttons?.length) {
      // linkMo -> linkM, linkPc -> linkP 변환 (Aligo API 규격)
      const transformedButtons = params.buttons.map(btn => {
        const { linkMo, linkPc, ...rest } = btn;
        return {
          ...rest,
          linkM: linkMo || btn.linkM,
          linkP: linkPc || btn.linkP,
        };
      });
      payload.buttons = JSON.stringify(transformedButtons);
    }
    
    const res = await this.post<any>('/template/add/', payload);
    return {
      ...res,
      tpl_code: res.tpl_code ?? res.data?.templtCode ?? res.data?.tpl_code,
    };
  }

  async updateTemplate(params: {
    senderKey: string;
    code: string;
    name: string;
    content: string;
    tpl_type?: string;
    tpl_advert?: string;
    tpl_extra?: string;
    title?: string;
    subtitle?: string;
    buttons?: Record<string, any>[];
  }) {
    const payload: Record<string, any> = {
      senderkey: params.senderKey,
      tpl_code: params.code,
      tpl_name: params.name,
      tpl_content: params.content,
    };
    if (params.tpl_type) payload.tpl_type = params.tpl_type;
    if (params.tpl_advert) payload.tpl_advert = params.tpl_advert;
    if (params.tpl_extra) payload.tpl_extra = params.tpl_extra;
    if (params.title) payload.tpl_title = params.title;
    if (params.subtitle) payload.tpl_subtitle = params.subtitle;
    
    if (params.buttons?.length) {
      const transformedButtons = params.buttons.map(btn => {
        const { linkMo, linkPc, ...rest } = btn;
        return {
          ...rest,
          linkM: linkMo || btn.linkM,
          linkP: linkPc || btn.linkP,
        };
      });
      payload.buttons = JSON.stringify(transformedButtons);
    }
    
    return this.post('/template/modify/', payload);
  }

  async deleteTemplate(code: string, senderKey: string) {
    return this.post('/template/del/', {
      tpl_code: code,
      senderkey: senderKey,
    });
  }

  async requestTemplateInspection(code: string, senderKey: string) {
    return this.post('/template/request/', {
      tpl_code: code,
      senderkey: senderKey,
    });
  }
}
