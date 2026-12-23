'use client';

// 로그인 통과 요건(서비스 접근 허용)을 못 채운 회원에게 보여 주는 안내 화면.
// API 의 `/auth/authorize` 가 코드를 내주지 않고 이리로 보낸다(`oauth_clients.requiredAccessOf`).
// 서비스로는 되돌려보내지 않는다 — 권한은 플랫폼 관리자가 관리 콘솔에서 준다.

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAuth } from '../../hooks/useAuth';
import { CONFIG } from '@/lib/constants';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const API_BASE = CONFIG.API_BASE;

function DeniedNotice() {
  const { user, logout } = useAuth();
  const clientId = useSearchParams().get('client_id');
  const [clientName, setClientName] = useState('');

  useEffect(() => {
    if (!clientId) return;
    fetch(`${API_BASE}/auth/client/${encodeURIComponent(clientId)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setClientName(data?.clientName ?? ''))
      .catch(() => {});
  }, [clientId]);

  const handleSwitchAccount = async () => {
    await logout();
    window.location.href = '/login';
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="text-center">
          <CardTitle className="text-2xl">이용 권한이 없습니다</CardTitle>
          <CardDescription>
            {clientName || '이 서비스'}은(는) 권한을 받은 계정만 이용할 수 있습니다.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-center text-muted-foreground leading-relaxed">
            {user?.email || user?.name
              ? `지금 로그인한 계정: ${user.email || user.name}`
              : '로그인한 계정에 권한이 없습니다.'}
            <br />
            관리자에게 권한을 요청한 뒤 서비스에서 다시 로그인해주세요.
          </p>
          <Button variant="outline" className="w-full" onClick={handleSwitchAccount}>
            다른 계정으로 로그인
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

export default function DeniedPage() {
  return (
    <Suspense>
      <DeniedNotice />
    </Suspense>
  );
}
