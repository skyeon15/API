'use client';

// 내 약관 동의 내역과 서비스별 마케팅 수신 설정. 수신 동의는 여기서 언제든 철회할 수 있어야 한다.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '../../../hooks/useAuth';
import { CONFIG } from '@/lib/constants';
import { apiFetch } from '@/lib/api';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';

const API_BASE = CONFIG.API_BASE;

interface ConsentRow {
  service: string;
  document: string;
  version: string;
  kind: 'agree' | 'notice';
  createdAt: string;
}

interface MarketingRow {
  service: string;
  agreed: boolean;
  updatedAt: string;
}

interface ServiceInfo {
  id: string;
  name: string;
  marketing: { label: string } | null;
  documents: { id: string; title: string }[];
}

const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString('ko-KR', { dateStyle: 'long', timeStyle: 'short' });

export default function ProfileConsentsPage() {
  const { user, loading: authLoading } = useAuth();
  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [consents, setConsents] = useState<ConsentRow[]>([]);
  const [marketing, setMarketing] = useState<MarketingRow[]>([]);
  const [saving, setSaving] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (authLoading || !user) return;
    Promise.all([
      fetch(`${API_BASE}/legal/documents`).then((res) => res.json()),
      apiFetch(`${API_BASE}/legal/consents`).then((res) => res.json()),
    ])
      .then(([docs, mine]) => {
        setServices(docs.services ?? []);
        setConsents(mine.consents ?? []);
        setMarketing(mine.marketing ?? []);
      })
      .catch(() => setError('동의 내역을 불러오지 못했습니다.'));
  }, [authLoading, user]);

  if (authLoading || !user) return null;

  const serviceOf = (id: string) => services.find((s) => s.id === id);
  // 수신 설정은 한 번이라도 연결한(문서에 동의했거나 수신 여부를 답한) 서비스만 보여 준다
  const marketingServices = services.filter(
    (s) =>
      s.marketing &&
      (consents.some((c) => c.service === s.id) || marketing.some((m) => m.service === s.id)),
  );

  const toggleMarketing = async (service: string, agreed: boolean) => {
    setSaving(service);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE}/legal/marketing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service, agreed }),
      });
      if (!res.ok) throw new Error();
      const state = await res.json();
      setMarketing((rows) => [
        { service, agreed: state.agreed, updatedAt: state.updatedAt },
        ...rows.filter((m) => m.service !== service),
      ]);
    } catch {
      setError('수신 설정을 저장하지 못했습니다. 잠시 후 다시 시도해주세요.');
    } finally {
      setSaving('');
    }
  };

  return (
    <div className="min-h-screen bg-muted/40 py-10 px-4">
      <div className="mx-auto max-w-2xl space-y-4">
        <p className="text-sm">
          <Link href="/profile" className="underline text-muted-foreground hover:text-foreground">
            ← 내 정보
          </Link>
        </p>
        {error && <p className="text-sm text-destructive">{error}</p>}

        <Card>
          <CardHeader>
            <CardTitle>마케팅 정보 수신</CardTitle>
            <CardDescription>
              서비스별로 혜택·이벤트 안내를 받을지 정합니다. 주문·예약·결제 같은 이용 안내는 이 설정과
              관계없이 발송됩니다.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {marketingServices.length === 0 ? (
              <p className="text-sm text-muted-foreground">수신 설정을 할 서비스가 없습니다.</p>
            ) : (
              <ul className="divide-y">
                {marketingServices.map((service) => {
                  const state = marketing.find((m) => m.service === service.id);
                  return (
                    <li key={service.id} className="flex items-center justify-between gap-4 py-3">
                      <div>
                        <p className="text-sm font-medium">{service.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {state
                            ? `${formatDateTime(state.updatedAt)} ${state.agreed ? '동의' : '수신 거부'}`
                            : '아직 선택하지 않았습니다'}
                        </p>
                      </div>
                      <Switch
                        checked={state?.agreed ?? false}
                        disabled={saving === service.id}
                        onCheckedChange={(checked) => toggleMarketing(service.id, checked)}
                        aria-label={`${service.name} 마케팅 정보 수신`}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>약관 동의 내역</CardTitle>
            <CardDescription>
              전체 문서는{' '}
              <Link href="/legal" className="underline">
                약관·정책
              </Link>
              에서 볼 수 있습니다.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {consents.length === 0 ? (
              <p className="text-sm text-muted-foreground">기록된 동의 내역이 없습니다.</p>
            ) : (
              <ul className="divide-y text-sm">
                {consents.map((c) => {
                  const service = serviceOf(c.service);
                  const title = service?.documents.find((d) => d.id === c.document)?.title ?? c.document;
                  return (
                    <li
                      key={`${c.service}/${c.document}/${c.version}`}
                      className="flex flex-wrap items-baseline justify-between gap-x-4 py-2.5"
                    >
                      <Link
                        href={`/legal/${c.service}/${c.document}?version=${c.version}`}
                        className="underline"
                      >
                        {service?.name ?? c.service} {title}
                      </Link>
                      <span className="text-xs text-muted-foreground">
                        {formatDateTime(c.createdAt)} {c.kind === 'agree' ? '동의' : '확인'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
