'use client';

// 약관 동의 화면. 서비스에 처음 연결할 때(또는 불리한 개정으로 다시 받아야 할 때) API 의
// `/auth/authorize` 가 이리로 보낸다. 동의를 적은 뒤 같은 authorize 주소로 되돌아가면 코드가 나간다.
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

interface PendingDocument {
  service: string;
  serviceName: string;
  document: string;
  title: string;
  kind: 'agree' | 'notice';
  version: string;
}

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
  const [pending, setPending] = useState<PendingDocument[] | null>(null);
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
        // 받을 것이 없으면(이미 동의했거나 뒤로 가기로 다시 들어온 경우) 바로 넘어간다
        if (!data.pending.length) {
          proceed();
          return;
        }
        setPending(data.pending);
        setMarketing(data.marketingPrompt);
      })
      .catch(() => setError('약관 정보를 불러오지 못했습니다. 새로 고친 뒤 다시 시도해주세요.'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, clientId]);

  const handleAgree = async () => {
    if (!pending) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE}/legal/consents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'sso_connect',
          documents: pending.map((doc) => ({
            service: doc.service,
            id: doc.document,
            version: doc.version,
          })),
          ...(marketing
            ? { marketing: { service: marketing.service, agreed: marketingAgreed } }
            : {}),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(
          typeof data?.message === 'string'
            ? data.message
            : '동의를 저장하지 못했습니다. 잠시 후 다시 시도해주세요.',
        );
        return;
      }
      proceed();
    } catch {
      setError('동의를 저장하지 못했습니다. 잠시 후 다시 시도해주세요.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!pending && !error) return null;

  const serviceLabel = clientName || '서비스';

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">약관 동의</CardTitle>
          <CardDescription>
            {serviceLabel} 이용을 시작하기 전에 아래 내용을 확인해주세요.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {pending && (
            <>
              <ul className="divide-y rounded-md border text-sm">
                {pending.map((doc) => (
                  <li
                    key={`${doc.service}/${doc.document}`}
                    className="flex items-center justify-between gap-3 px-3 py-2.5"
                  >
                    <span>
                      <span className="text-muted-foreground">{doc.serviceName}</span>{' '}
                      <span className="font-medium">{doc.title}</span>
                    </span>
                    <a
                      href={`/legal/${doc.service}/${doc.document}?version=${doc.version}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shrink-0 text-xs underline text-muted-foreground hover:text-foreground"
                    >
                      보기
                    </a>
                  </li>
                ))}
              </ul>

              {marketing && (
                <label className="flex items-center gap-2.5 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-[var(--primary)]"
                    checked={marketingAgreed}
                    onChange={(e) => setMarketingAgreed(e.target.checked)}
                  />
                  <span>(선택) {marketing.label}</span>
                </label>
              )}

              <Button className="w-full" onClick={handleAgree} disabled={submitting}>
                {submitting ? '저장 중...' : '동의하고 계속'}
              </Button>

              <p className="text-xs text-center text-muted-foreground leading-relaxed">
                «동의하고 계속»을 누르면 위 이용약관에 동의하고 개인정보처리방침을 확인한 것으로 기록됩니다.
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
