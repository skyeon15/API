'use client';

import { Suspense, useState, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../../hooks/useAuth';
import { clearLoginNotice, flushLoginNotice, markLoginNotice, useLegalNotice } from '../../hooks/useLegalNotice';
import { CONFIG } from '@/lib/constants';
import { LegalNoticeLinks } from '@/components/legal-notice-links';
import { EmailCodeForm, SmsCodeForm } from '@/components/email-code-form';
import { isProfileComplete } from '@/lib/profile';
import { resolvePostAuthDestination, safeInternalPath } from '@/lib/auth-redirect';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const API_BASE = CONFIG.API_BASE;

const METHOD_LABELS: Record<string, string> = {
  kakao: '카카오', naver: '네이버', google: 'Google', apple: 'Apple', email: '이메일', sms: '휴대폰 문자',
};

/** 소셜 로그인이 실패해 돌아온 이유. 주소의 값은 그대로 보이지 않고 아는 이름만 쓴다. */
function socialErrorText(params: { get(name: string): string | null }) {
  if (params.get('social_error') !== 'exists') {
    return '로그인 시간이 지났거나 처음 시작한 브라우저가 아닙니다. 다시 시도해 주세요.';
  }
  const methods = (params.get('methods') ?? '').split(',')
    .filter((method) => Object.hasOwn(METHOD_LABELS, method)).map((method) => METHOD_LABELS[method]);
  const how = methods.length ? `전에 쓰던 로그인 수단(${methods.join(', ')})` : '전에 쓰던 로그인 수단';
  return `이미 가입된 회원입니다. ${how}으로 로그인한 뒤 내 정보에서 이 계정을 연결해 주세요. 본인이 가입한 적이 없다면 고객센터로 문의해 주세요.`;
}

interface ClientInfo {
  clientId: string;
  clientName: string;
  logoUrl?: string;
  primaryColor?: string;
}

function LoginForm() {
  const [clientInfo, setClientInfo] = useState<ClientInfo | null>(null);

  const [smsEnabled, setSmsEnabled] = useState(false);
  const [codeMethod, setCodeMethod] = useState<'email' | 'sms'>('email');

  const { user, loading: authLoading, refresh } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();

  const clientId = searchParams.get('client_id');
  const legalDocuments = useLegalNotice(clientId);
  const redirectPath = safeInternalPath(searchParams.get('redirect'), '/profile');

  // 1. 클라이언트 정보(브랜딩) 가져오기
  useEffect(() => {
    if (clientId) {
      fetch(`${API_BASE}/auth/client/${clientId}`)
        .then((res) => res.json())
        .then((data) => {
          setClientInfo(data);
          // 동적 테마 적용 (CSS 변수 변경)
          if (data.primaryColor) {
            document.documentElement.style.setProperty('--primary', data.primaryColor);
          }
        })
        .catch(console.error);
    }
  }, [clientId]);

  // 문자 로그인은 서버에 설정돼 있을 때만 버튼을 보인다
  useEffect(() => {
    fetch(`${API_BASE}/auth/sms/status`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : {}))
      .then((status: { enabled?: boolean }) => setSmsEnabled(status.enabled === true))
      .catch(() => setSmsEnabled(false));
  }, []);

  // 2. 로그인 성공 시 처리
  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      // 끝내지 못한 로그인에서 남은 것은 버린다
      if (searchParams.get('social_error')) clearLoginNotice();
      return;
    }
    flushLoginNotice();

    // 필수정보(가입 완료) 미입력 시 가입 정보 입력 페이지로 유도 (OIDC 파라미터 보존)
    if (!isProfileComplete(user)) {
      const qs = searchParams.toString();
      router.replace(qs ? `/register?${qs}` : '/register');
      return;
    }

    const dest = resolvePostAuthDestination(
      searchParams as unknown as URLSearchParams,
      API_BASE,
    );
    if ('external' in dest) {
      // OIDC 흐름: 인증 코드를 받기 위해 API의 authorize 엔드포인트로 이동
      window.location.href = dest.external;
    } else {
      router.replace(dest.internal);
    }
  }, [user, authLoading, searchParams, router]);

  // 코드 인증이 끝난 때. 아래 안내를 보고 로그인한 것이므로 약관 동의를 함께 적는다
  const handleCodeSuccess = async () => {
    markLoginNotice(legalDocuments);
    await refresh();
  };

  const handleSocialLogin = (provider: string) => {
    markLoginNotice(legalDocuments);
    // 소셜 로그인 후 다시 이 페이지로 돌아오도록 설정 (redirect 파라미터 유지)
    const returnUrl = new URL(window.location.href);
    returnUrl.searchParams.set('redirect', redirectPath);
    returnUrl.searchParams.delete('social_error');
    returnUrl.searchParams.delete('methods');
    window.location.href = `${API_BASE}/auth/${provider}?redirect=${encodeURIComponent(returnUrl.toString())}`;
  };

  if (authLoading || user) return null;

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          {clientInfo?.logoUrl ? (
            <img src={clientInfo.logoUrl} alt={clientInfo.clientName} className="h-12 mx-auto mb-4" />
          ) : (
            <div className="w-12 h-12 bg-primary rounded-full mx-auto mb-4 flex items-center justify-center text-white font-bold">
              ID
            </div>
          )}
          <CardTitle className="text-2xl">
            {clientInfo ? `${clientInfo.clientName} 로그인` : '로그인'}
          </CardTitle>
          <CardDescription>
            {clientInfo ? '계정으로 계속하려면 로그인하세요' : '소셜 계정 또는 이메일로 시작하세요'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {searchParams.get('social_error') && (
            <p role="alert" className="text-sm text-center text-destructive">
              {socialErrorText(searchParams)}
            </p>
          )}
          <div className="grid grid-cols-1 gap-2">
            <Button
              variant="outline"
              className="bg-[#FEE500] text-[#191919] border-none hover:bg-[#FEE500]/90"
              onClick={() => handleSocialLogin('kakao')}
            >
              카카오로 시작하기
            </Button>
            <Button
              variant="outline"
              className="bg-[#03C75A] text-white border-none hover:bg-[#03C75A]/90"
              onClick={() => handleSocialLogin('naver')}
            >
              네이버로 시작하기
            </Button>
            <Button
              variant="outline"
              className="bg-white text-gray-700 border hover:bg-gray-50"
              onClick={() => handleSocialLogin('google')}
            >
              Google로 시작하기
            </Button>
          </div>

          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <div className="h-px flex-1 bg-border" />또는 {codeMethod === 'sms' ? '휴대폰 문자' : '이메일'}로 로그인<div className="h-px flex-1 bg-border" />
          </div>
          {codeMethod === 'sms' ? <SmsCodeForm onSuccess={handleCodeSuccess} /> : <EmailCodeForm onSuccess={handleCodeSuccess} />}
          {smsEnabled && (
            <Button
              variant="outline"
              className="w-full"
              onClick={() => setCodeMethod(codeMethod === 'sms' ? 'email' : 'sms')}
            >
              {codeMethod === 'sms' ? '이메일 코드로 로그인' : '휴대폰 문자로 로그인'}
            </Button>
          )}

          {/* 의면적 동의 고지 */}
          <p className="text-xs text-center text-muted-foreground leading-relaxed">
            로그인 시{' '}
            <LegalNoticeLinks documents={legalDocuments} />
            에 동의하는 것으로 간주됩니다.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
