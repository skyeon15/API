'use client';

// 마케팅 수신 동의 화면. 수신 동의를 받는 서비스에 처음 연결할 때 API 의 `/auth/authorize` 가
// 이리로 보낸다. 답(거절 포함)을 적은 뒤 같은 authorize 주소로 되돌아가면 코드가 나간다.
// 약관·방침은 동의를 따로 적지 않는다 — 이용하면 적용되므로 링크로 알리기만 한다.
// 🔴 이 화면은 redirect_uri 로 직접 보내지 않는다 — 검증은 authorize 가 한다.

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useAuth } from '../../hooks/useAuth';
import { CONFIG } from '@/lib/constants';
import { apiFetch } from '@/lib/api';
import { resolvePostAuthDestination } from '@/lib/auth-redirect';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const API_BASE = CONFIG.API_BASE;

interface MarketingPrompt {
  service: string;
  serviceName: string;
  label: string;
}

function ConsentForm() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const clientId = searchParams.get('client_id');

  const [clientName, setClientName] = useState('');
  const [marketing, setMarketing] = useState<MarketingPrompt | null>(null);
  const [marketingAgreed, setMarketingAgreed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const proceed = () => {
    const dest = resolvePostAuthDestination(
      searchParams as unknown as URLSearchParams,
      API_BASE,
    );
    if ('external' in dest) window.location.href = dest.external;
    else router.replace(dest.internal);
  };

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      // 세션이 끊겼으면 로그인부터 — 로그인 화면이 같은 파라미터로 authorize 를 다시 태운다
      router.replace(`/login?${searchParams.toString()}`);
      return;
    }
    if (clientId) {
      fetch(`${API_BASE}/auth/client/${encodeURIComponent(clientId)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (!data) return;
          setClientName(data.clientName ?? '');
          if (data.primaryColor) {
            document.documentElement.style.setProperty('--primary', data.primaryColor);
          }
        })
        .catch(() => {});
    }
    const query = clientId ? `?service=${encodeURIComponent(clientId)}` : '';
    apiFetch(`${API_BASE}/legal/consents${query}`)
      .then((res) => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then((data) => {
        // 물을 것이 없으면(이미 답했거나 뒤로 가기로 다시 들어온 경우) 바로 넘어간다
        if (!data.marketingPrompt) {
          proceed();
          return;
        }
        setMarketing(data.marketingPrompt);
      })
      .catch(() => setError('정보를 불러오지 못했습니다. 새로 고친 뒤 다시 시도해주세요.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, clientId]);

  const handleContinue = async () => {
    if (!marketing) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE}/legal/marketing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service: marketing.service,
          agreed: marketingAgreed,
          method: 'sso_connect',
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(
          typeof data?.message === 'string'
            ? data.message
            : '선택을 저장하지 못했습니다. 잠시 후 다시 시도해주세요.',
        );
        return;
      }
      proceed();
    } catch {
      setError('선택을 저장하지 못했습니다. 잠시 후 다시 시도해주세요.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!marketing && !error) return null;

  const serviceLabel = clientName || '서비스';

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">{serviceLabel} 시작하기</CardTitle>
          <CardDescription>혜택·이벤트 안내를 받을지 선택해주세요.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {marketing && (
            <>
              <label className="flex items-center gap-2.5 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-[var(--primary)]"
                  checked={marketingAgreed}
                  onChange={(e) => setMarketingAgreed(e.target.checked)}
                />
                <span>(선택) {marketing.label}</span>
              </label>

              <Button className="w-full" onClick={handleContinue} disabled={submitting}>
                {submitting ? '저장 중...' : '계속'}
              </Button>

              <p className="text-xs text-center text-muted-foreground leading-relaxed">
                서비스를 이용하면{' '}
                <a href="/terms" target="_blank" rel="noopener noreferrer" className="underline">
                  이용약관
                </a>
                과{' '}
                <a
                  href={`/legal/${marketing.service}/privacy`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                >
                  개인정보처리방침
                </a>
                이 적용됩니다.
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default function ConsentPage() {
  return (
    <Suspense>
      <ConsentForm />
    </Suspense>
  );
}
