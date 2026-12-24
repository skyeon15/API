'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Turnstile, type TurnstileInstance } from '@marsidev/react-turnstile';
import { CONFIG } from '@/lib/constants';
import { apiFetch } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

// 보내는 수단마다 다른 것. 나머지 흐름(사람 확인·재전송·남은 시간)은 같다
const CHANNELS = {
  email: {
    field: 'email',
    label: '이메일',
    input: { type: 'email', autoComplete: 'email', maxLength: 254, placeholder: 'name@example.com' },
    normalize: (value: string) => value.trim().toLowerCase(),
    preparing: '이메일 로그인을 준비하고 있습니다.',
    unavailable: '현재 이메일 인증을 사용할 수 없습니다. 다른 로그인 수단을 이용해주세요.',
    sent: '메일로 보낸 코드를 입력해주세요.',
    sendFailed: '인증 메일을 보내지 못했습니다.',
    change: '이메일 변경',
    submit: '이메일로 로그인',
    link: '인증하고 연결하기',
  },
  sms: {
    // API 요청 로그가 이 이름을 가린다. 바꾸면 app.module.ts 의 redact 도 함께 바꾼다
    field: 'loginPhone',
    label: '휴대폰 번호',
    input: { type: 'tel', autoComplete: 'tel', maxLength: 20, placeholder: '010-1234-5678' },
    normalize: (value: string) => value.trim(),
    preparing: '문자 로그인을 준비하고 있습니다.',
    unavailable: '현재 문자 인증을 사용할 수 없습니다. 다른 로그인 수단을 이용해주세요.',
    sent: '문자로 보낸 코드를 입력해주세요.',
    sendFailed: '인증 문자를 보내지 못했습니다.',
    change: '번호 변경',
    submit: '문자로 로그인',
    link: '인증하고 번호 변경',
  },
} as const;

interface FormProps {
  channel: keyof typeof CHANNELS;
  purpose?: 'login' | 'link';
  initialValue?: string;
  /** 넘겨받은 값으로만 인증한다(이 폼에서 고치지 못한다) */
  fixedTarget?: boolean;
  onSuccess: () => void | Promise<void>;
}

export function EmailCodeForm({ initialEmail, ...props }: Omit<FormProps, 'channel' | 'initialValue'> & { initialEmail?: string }) {
  return <CodeForm channel="email" initialValue={initialEmail} {...props} />;
}

export function SmsCodeForm({ onSuccess }: Pick<FormProps, 'onSuccess'>) {
  return (
    <div className="space-y-3">
      <CodeForm channel="sms" onSuccess={onSuccess} />
      <p className="text-xs text-muted-foreground leading-relaxed">
        처음이면 인증한 번호로 가입됩니다. 국내 휴대폰 번호만 사용할 수 있으니 해외 번호라면 소셜 계정이나 이메일을 이용해주세요.
      </p>
    </div>
  );
}

/** 문자가 유일한 로그인 수단인 회원이 번호를 바꿀 때 새 번호를 확인한다. `phone` 이 있으면 열린다. */
export function PhoneChangeDialog({ phone, onClose, onSuccess }: {
  phone: string | null;
  onClose: () => void;
  onSuccess: () => void | Promise<void>;
}) {
  return (
    <Dialog open={phone !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>새 번호 확인</DialogTitle>
          <DialogDescription>
            지금은 문자로만 로그인할 수 있는 계정입니다. 다음에도 로그인할 수 있도록 새 번호를 확인해주세요.
          </DialogDescription>
        </DialogHeader>
        {phone !== null && <CodeForm channel="sms" purpose="link" initialValue={phone} fixedTarget onSuccess={onSuccess} />}
      </DialogContent>
    </Dialog>
  );
}

function CodeForm({ channel, purpose = 'login', initialValue = '', fixedTarget = false, onSuccess }: FormProps) {
  const text = CHANNELS[channel];
  const id = useId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [target, setTarget] = useState(initialValue);
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState<{ id: string; target: string; expiresAt: number } | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // 사람 확인(Cloudflare Turnstile). 공개키가 없으면 API 도 확인하지 않는다
  const [siteKey, setSiteKey] = useState<string | null>(null);
  const [humanToken, setHumanToken] = useState('');
  const [humanFailed, setHumanFailed] = useState(false);
  const turnstile = useRef<TurnstileInstance>(null);
  const base = `${CONFIG.API_BASE}/auth/${channel}${purpose === 'link' ? '/link' : ''}`;
  const send = purpose === 'link' ? apiFetch : fetch;

  useEffect(() => {
    let cancelled = false;
    fetch(`${CONFIG.API_BASE}/auth/${channel}/status`, { cache: 'no-store' })
      .then(async (res) => (res.ok ? res.json() : {}))
      .then((status) => {
        if (cancelled) return;
        setSiteKey(status.turnstileSiteKey || null);
        setEnabled(status.enabled === true);
      })
      .catch(() => { if (!cancelled) setEnabled(false); });
    return () => { cancelled = true; };
  }, [channel]);

  useEffect(() => {
    if (!challenge && retryAt <= Date.now()) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [challenge, retryAt]);

  const retryIn = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const expiresIn = challenge ? Math.max(0, Math.ceil((challenge.expiresAt - now) / 1000)) : 0;

  const awaitingHuman = Boolean(siteKey) && !humanToken;

  async function post(path: string, body: Record<string, string>) {
    const response = await send(`${base}/${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 429 && Number.isFinite(data.retryAfter)) {
        setRetryAt(Date.now() + data.retryAfter * 1000);
        setNow(Date.now());
      }
      throw new Error(typeof data.message === 'string' ? data.message : '인증 요청에 실패했습니다.');
    }
    return data;
  }

  async function requestCode() {
    setBusy(true);
    setError('');
    try {
      const address = text.normalize(target);
      const data = await post('request', { [text.field]: address, ...(humanToken && { turnstileToken: humanToken }) });
      setChallenge({ id: data.challengeId, target: address, expiresAt: Date.now() + data.expiresIn * 1000 });
      setRetryAt(Date.now() + data.retryAfter * 1000);
      setNow(Date.now());
      setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : text.sendFailed);
    } finally {
      // 확인 결과는 한 번만 쓸 수 있어 다음 요청에 쓸 것을 새로 받아 둔다
      setHumanToken('');
      turnstile.current?.reset();
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge) { await requestCode(); return; }
    setBusy(true);
    setError('');
    try {
      await post('verify', { [text.field]: challenge.target, challengeId: challenge.id, code });
      setCode('');
      setChallenge(null);
      await onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '인증에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  }

  if (enabled === null) return <p className="text-sm text-muted-foreground">{text.preparing}</p>;
  if (!enabled) return <p className="text-sm text-muted-foreground">{text.unavailable}</p>;

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor={`${id}-target`}>{text.label}</Label>
        <Input id={`${id}-target`} {...text.input} value={target} required
          readOnly={fixedTarget || Boolean(challenge)} disabled={busy}
          onChange={(event) => setTarget(event.target.value)} />
      </div>
      {challenge && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-code`}>6자리 인증코드</Label>
          <Input id={`${id}-code`} type="text" inputMode="numeric" autoComplete="one-time-code"
            pattern="[0-9]{6}" maxLength={6} value={code} required autoFocus disabled={busy}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
          <p className="text-xs text-muted-foreground" role="status">
            {expiresIn > 0 ? `${text.sent} 남은 시간 ${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')}` : '인증코드가 만료되었습니다. 새 코드를 받아주세요.'}
          </p>
          <div className="flex justify-between gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={busy || retryIn > 0 || awaitingHuman}
              onClick={requestCode}>{retryIn > 0 ? `${retryIn}초 후 재전송` : '코드 재전송'}</Button>
            {!fixedTarget && <Button type="button" variant="ghost" size="sm" disabled={busy}
              onClick={() => { setChallenge(null); setCode(''); setError(''); }}>{text.change}</Button>}
          </div>
        </div>
      )}
      {siteKey && (
        <Turnstile ref={turnstile} siteKey={siteKey}
          options={{ action: `${channel}-${purpose}`, language: 'ko', size: 'flexible', appearance: 'interaction-only' }}
          scriptOptions={{ onError: () => setHumanFailed(true) }}
          onSuccess={(token) => { setHumanToken(token); setHumanFailed(false); }}
          onExpire={() => setHumanToken('')}
          onError={() => { setHumanToken(''); setHumanFailed(true); }} />
      )}
      {humanFailed && awaitingHuman && (
        <p role="alert" className="text-sm text-destructive">
          보안 확인을 불러오지 못했습니다. 새로고침하거나 다른 로그인 수단을 이용해주세요.
        </p>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button className="w-full" type="submit"
        disabled={busy || (challenge ? code.length !== 6 || expiresIn === 0 : retryIn > 0 || awaitingHuman)}>
        {busy ? '처리 중…' : challenge ? (purpose === 'link' ? text.link : text.submit) : retryIn > 0 ? `${retryIn}초 후 다시 요청` : awaitingHuman && !humanFailed ? '보안 확인 중…' : '인증코드 받기'}
      </Button>
      {purpose === 'link' && channel === 'email' && (
        <p className="text-xs text-muted-foreground leading-relaxed">
          인증한 이메일로 소셜 로그인 없이 로그인할 수 있습니다. 프로필의 연락처 이메일과 별도로 관리됩니다.
        </p>
      )}
    </form>
  );
}
