'use client';

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { CONFIG } from '@/lib/constants';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

const API_BASE = CONFIG.API_BASE;

type Member = {
  userId: string;
  name: string | null;
  email: string | null;
  services: string[];
};

/** 회원별로 쓸 수 있는 API 를 켜고 끈다(플랫폼 ADMIN 전용). 끄면 이미 발급된 키도 바로 막힌다. */
export function ApiGrantsSection({
  services,
  onChanged,
}: {
  services: { value: string; label: string }[];
  onChanged: () => void;
}) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await apiFetch(`${API_BASE}/auth/api-grants`);
    if (res.ok) setMembers(await res.json());
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (target: { userId?: string; email?: string }, next: string[]) => {
    setBusy(true);
    setError('');
    try {
      const res = await apiFetch(`${API_BASE}/auth/api-grants`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...target, services: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || '권한을 바꾸지 못했습니다.');
      setMembers(data);
      onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '권한을 바꾸지 못했습니다.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = (list: string[], value: string) =>
    list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

  const toggleMember = (member: Member, service: { value: string; label: string }) => {
    const removing = member.services.includes(service.value);
    if (
      removing &&
      !confirm(
        `${member.name ?? '이 회원'}의 '${service.label}' 권한을 끌까요? 이 회원의 API 키로 연동된 서비스가 바로 중단됩니다.`,
      )
    )
      return;
    save({ userId: member.userId }, toggle(member.services, service.value));
  };

  const add = async () => {
    const target = email.trim();
    if (!target || picked.length === 0) {
      setError('이메일을 입력하고 열어 줄 API를 고르세요.');
      return;
    }
    // 저장은 목록 전체를 맞추므로, 이미 권한이 있는 회원이면 기존 권한에 더한다.
    const existing = members.find((m) => m.email === target)?.services ?? [];
    if (await save({ email: target }, [...new Set([...existing, ...picked])])) {
      setEmail('');
      setPicked([]);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>회원별 API 권한</CardTitle>
        <CardDescription>
          회원은 여기서 열어 준 API만 자기 키에 켤 수 있습니다. 끄면 이미 발급된 키도 바로 막힙니다.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {members.map((member) => (
          <div key={member.userId} className="p-3 border rounded-lg space-y-2">
            <p className="text-sm font-medium">
              {member.name || '(이름 없음)'}
              <span className="text-xs text-muted-foreground ml-2">{member.email}</span>
            </p>
            <div className="flex flex-wrap gap-2">
              {services.map((service) => (
                <Badge
                  key={service.value}
                  variant={member.services.includes(service.value) ? 'default' : 'outline'}
                  className="cursor-pointer"
                  onClick={() => !busy && toggleMember(member, service)}
                >
                  {service.label}
                </Badge>
              ))}
            </div>
          </div>
        ))}

        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {services.map((service) => (
              <Badge
                key={service.value}
                variant={picked.includes(service.value) ? 'default' : 'outline'}
                className="cursor-pointer"
                onClick={() => setPicked((prev) => toggle(prev, service.value))}
              >
                {service.label}
              </Badge>
            ))}
          </div>
          <div className="flex gap-2">
            <Input
              placeholder="권한을 줄 회원의 이메일"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <Button variant="secondary" className="shrink-0" onClick={add} disabled={busy}>
              권한 주기
            </Button>
          </div>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
