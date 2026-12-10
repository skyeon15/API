'use client';

/**
 * 회원 탈퇴. 연동 서비스(bbforest 등)의 «회원 탈퇴» 링크도 이 화면으로 온다 —
 * 계정은 플랫폼 하나라 서비스마다 따로 탈퇴하는 길을 두지 않는다.
 *
 * 탈퇴를 막지 않고 알린 뒤 진행한다(2026-12-10 결정). 각 서비스의 주문·포인트는
 * 플랫폼이 모르므로 공통 안내로 적는다.
 */
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '../../../hooks/useAuth';
import { apiFetch } from '@/lib/api';
import { CONFIG } from '@/lib/constants';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const API_BASE = CONFIG.API_BASE;

interface Preview {
  services: { clientId: string; clientName: string }[];
  cards: number;
  keepsPaymentRecords: boolean;
  blockedReason: string | null;
}

export default function WithdrawPage() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (authLoading || user || done) return;
    router.replace(`/login?${new URLSearchParams({ redirect: '/profile/withdraw' })}`);
  }, [authLoading, user, done, router]);

  useEffect(() => {
    if (!user) return;
    apiFetch(`${API_BASE}/auth/me/withdrawal`)
      .then(async (res) => {
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || '탈퇴 정보를 불러오지 못했습니다.');
        setPreview(await res.json());
      })
      .catch((e) => setError(e instanceof Error ? e.message : '탈퇴 정보를 불러오지 못했습니다.'));
  }, [user]);

  const handleWithdraw = async () => {
    setSubmitting(true);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE}/auth/me/withdrawal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || '탈퇴에 실패했습니다.');
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '탈퇴에 실패했습니다.');
    } finally {
      setSubmitting(false);
    }
  };

  if (done) {
    return (
      <main className="min-h-screen bg-muted/40 flex items-center justify-center px-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>탈퇴가 완료되었습니다</CardTitle>
            <CardDescription>그동안 이용해 주셔서 감사합니다.</CardDescription>
          </CardHeader>
        </Card>
      </main>
    );
  }

  if (authLoading || !user) return null;

  return (
    <main className="min-h-screen bg-muted/40 px-4 py-10">
      <Card className="w-full max-w-lg mx-auto">
        <CardHeader>
          <CardTitle>회원 탈퇴</CardTitle>
          <CardDescription>탈퇴하기 전에 아래 내용을 확인해 주세요.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 text-sm">
          {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
          {!preview && !error && <p className="text-muted-foreground">불러오는 중…</p>}
          {preview && (
            <>
              <section className="space-y-2">
                <h2 className="font-semibold">함께 이용할 수 없게 되는 서비스</h2>
                {preview.services.length ? (
                  <ul className="list-disc pl-5 space-y-1">
                    {preview.services.map((s) => <li key={s.clientId}>{s.clientName}</li>)}
                  </ul>
                ) : (
                  <p className="text-muted-foreground">연결된 서비스가 없습니다.</p>
                )}
                <p className="text-muted-foreground">
                  이 계정은 파란대나무숲의 모든 서비스에서 함께 쓰는 계정입니다. 탈퇴하면 위 서비스에 더 이상 로그인할 수 없습니다.
                </p>
              </section>

              <section className="space-y-2">
                <h2 className="font-semibold">주문·포인트·정기결제</h2>
                <ul className="list-disc pl-5 space-y-1">
                  <li>이미 결제한 주문은 그대로 처리되며, 배송 안내는 주문할 때 적은 연락처로 보내 드립니다.</li>
                  <li>탈퇴 뒤에는 주문 내역을 직접 볼 수 없습니다. 교환·환불은 각 서비스 고객센터로 문의해 주세요.</li>
                  <li>남은 포인트·적립금은 사라지며 되살릴 수 없습니다.</li>
                  <li>
                    정기결제와 등록한 결제 카드{preview.cards ? `(${preview.cards}개)` : ''}는 모두 해지·삭제됩니다.
                  </li>
                </ul>
              </section>

              <section className="space-y-2">
                <h2 className="font-semibold">개인정보</h2>
                <p>
                  {preview.keepsPaymentRecords
                    ? '결제 기록이 있어 이름·이메일·전화번호는 전자상거래법에 따라 5년 동안 따로 보관한 뒤 파기합니다. 그 밖의 정보는 바로 파기합니다.'
                    : '계정에 저장된 개인정보는 바로 파기합니다.'}
                </p>
                <p className="text-muted-foreground">
                  각 서비스의 주문 기록도 같은 법에 따라 해당 서비스가 보관 기간 동안 따로 보관합니다.
                  같은 소셜 계정으로 다시 가입하면 새 계정으로 시작합니다.
                </p>
              </section>

              {preview.blockedReason ? (
                <Alert variant="destructive"><AlertDescription>{preview.blockedReason}</AlertDescription></Alert>
              ) : (
                <>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={agreed}
                      onChange={(e) => setAgreed(e.target.checked)}
                    />
                    <span>안내를 모두 확인했으며 탈퇴합니다.</span>
                  </label>
                  <Button
                    variant="destructive"
                    className="w-full"
                    disabled={!agreed || submitting}
                    onClick={handleWithdraw}
                  >
                    {submitting ? '처리 중…' : '회원 탈퇴'}
                  </Button>
                </>
              )}
            </>
          )}
          <Link href="/profile" className="block text-center text-muted-foreground hover:text-foreground">
            돌아가기
          </Link>
        </CardContent>
      </Card>
    </main>
  );
}
