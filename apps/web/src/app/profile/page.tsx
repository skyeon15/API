'use client';
import { apiFetch } from '@/lib/api';
import { EmailLoginSettings } from '@/components/email-login-settings';
import { PhoneChangeDialog } from '@/components/email-code-form';
import { PHONE_VERIFICATION_REQUIRED } from '@/lib/profile';
import { CONFIG } from '@/lib/constants';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useAuth } from '../../hooks/useAuth';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { scopeDetail, scopeLabel } from '@/lib/sso-scopes';
import { openPostcodeSearch } from '@/lib/postcode';
import {
  StripeAddressField,
  type OverseasAddress,
} from '@/components/stripe-address-field';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  COUNTRY_OPTIONS,
  DEFAULT_COUNTRY,
  splitPhone,
  toE164,
  type CountryCode,
} from '@/lib/phone';

const API_BASE = CONFIG.API_BASE;

// 로그인 수단으로 등록할 수 있는 소셜 계정 전부. 연결하지 않은 것도 목록에 보인다.
// 애플은 웹 인증 흐름이 없어 앱에서 애플로 로그인할 때만 생긴다.
const SOCIAL_PROVIDERS: { id: string; label: string; linkable: boolean }[] = [
  { id: 'kakao', label: '카카오', linkable: true },
  { id: 'naver', label: '네이버', linkable: true },
  { id: 'google', label: '구글', linkable: true },
  { id: 'apple', label: '애플', linkable: false },
];
const socialLabel = (id: string) => SOCIAL_PROVIDERS.find(p => p.id === id)?.label ?? id;

interface SocialAccount {
  provider: string;
  syncedAt: string;
}

interface Grant {
  clientId: string;
  client: {
    clientName: string;
    logoUrl?: string;
  };
  grantedScopes: string[];
  createdAt: string;
}

export default function ProfilePage() {
  const { user, loading: authLoading, refresh, logout } = useAuth();
  const router = useRouter();

  // Profile fields
  const [profile, setProfile] = useState({
    name: '',
    nickname: '',
    profileImageUrl: '',
    email: '',
    birthDate: '',
    gender: '',
    phone: '',
    address: '',
    detailAddress: '',
    zipCode: '',
    addressCountry: '',
    addressCity: '',
    addressState: '',
  });

  // 전화번호는 로그인 수단이 아니라 연락처다 — 가입창과 같이 국가코드 + 번호로 받는다.
  // 저장 형식이 국내는 국내표기, 해외는 E.164 라 국가를 따로 들고 있어야 한다.
  const [country, setCountry] = useState<CountryCode>(DEFAULT_COUNTRY);

  // 주소: 국내는 다음 우편번호(국내 주소만 준다), 그 밖의 나라는 Stripe Address Element.
  // 가입창과 같은 규칙이다 — 여기서도 고칠 수 있어야 해외 사용자가 이사를 갈 수 있다.
  const [overseasAddress, setOverseasAddress] = useState(false);
  const [overseasComplete, setOverseasComplete] = useState(true);

  const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [socialNotice, setSocialNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [profileError, setProfileError] = useState('');
  // 문자로만 로그인하는 회원이 번호를 고치면 새 번호를 확인한 뒤 다시 저장한다
  const [phoneToVerify, setPhoneToVerify] = useState<string | null>(null);
  const [profileSuccess, setProfileSuccess] = useState(false);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      router.replace('/login?redirect=/profile');
      return;
    }
    // 저장된 번호를 (국가, 국내표기)로 되돌려 채운다.
    const stored = user.phone ? splitPhone(user.phone) : null;
    if (stored) setCountry(stored.country);
    if (user.addressCountry && user.addressCountry !== 'KR') setOverseasAddress(true);

    setProfile({
      name: user.name || '',
      nickname: user.nickname || '',
      profileImageUrl: user.profileImageUrl || '',
      email: user.email || '',
      birthDate: user.birthDate || '',
      gender: user.gender || '',
      phone: stored ? stored.national : '',
      address: user.address || '',
      detailAddress: user.detailAddress || '',
      zipCode: user.zipCode || '',
      addressCountry: user.addressCountry || '',
      addressCity: user.addressCity || '',
      addressState: user.addressState || '',
    });
    fetchIamData();
  }, [user, authLoading]);

  const fetchIamData = async () => {
    try {
      const [socialRes, grantRes] = await Promise.all([
        fetch(`${API_BASE}/auth/social`, { credentials: 'include' }),
        fetch(`${API_BASE}/auth/grants`, { credentials: 'include' }),
      ]);
      const socialData = await socialRes.json();
      setSocialAccounts(Array.isArray(socialData) ? socialData : []);
      const grantData = await grantRes.json();
      setGrants(Array.isArray(grantData) ? grantData : []);
    } catch (err) {
      console.error('Failed to fetch IAM data', err);
    }
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveProfile();
  };

  const saveProfile = async () => {
    setProfileError('');
    setProfileSuccess(false);

    const e164 = toE164(country, profile.phone);
    if (!e164) {
      setProfileError('전화번호를 정확히 입력해주세요.');
      return;
    }
    // 주소는 선택이지만, 적기 시작했다면 끝까지 받아야 쓸 수 있는 주소가 된다.
    if (overseasAddress && profile.address.trim() && !overseasComplete) {
      setProfileError('주소를 끝까지 입력해주세요.');
      return;
    }

    setLoading(true);
    try {
      const res = await apiFetch(`${API_BASE}/auth/me`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...profile, phone: e164 }),
        credentials: 'include',
      });
      if (!res.ok) {
        // 중복 번호처럼 서버가 이유를 주는 경우가 있다 — 삼키지 않는다.
        const data = await res.json().catch(() => ({}));
        if (data.code === PHONE_VERIFICATION_REQUIRED) {
          setPhoneToVerify(profile.phone);
          return;
        }
        throw new Error(data.message || '');
      }
      await refresh();
      setProfileSuccess(true);
    } catch (err) {
      setProfileError(
        (err instanceof Error && err.message) || '프로필 업데이트에 실패했습니다.',
      );
    } finally {
      setLoading(false);
    }
  };

  // 연결을 마치고 돌아오면 결과가 쿼리로 온다. 한 번 보여 주고 주소에서 지운다.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linked = params.get('social_linked');
    const error = params.get('social_error');
    if (!linked && !error) return;
    setSocialNotice(
      linked
        ? { ok: true, text: `${socialLabel(linked)} 계정을 연결했습니다.` }
        : { ok: false, text: error as string },
    );
    window.history.replaceState(null, '', window.location.pathname);
  }, []);

  const handleLinkSocial = async (provider: string) => {
    setSocialNotice(null);
    try {
      // 서버가 이 브라우저에 연결 표식을 심은 뒤, 평소 소셜 로그인 주소로 이동한다.
      const res = await apiFetch(`${API_BASE}/auth/social/link/${provider}`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.message || '연결을 시작하지 못했습니다.');
      }
      const back = `${window.location.origin}/profile`;
      window.location.href = `${API_BASE}/auth/${provider}?redirect=${encodeURIComponent(back)}`;
    } catch (err: any) {
      setSocialNotice({ ok: false, text: err.message });
    }
  };

  const handleUnlinkSocial = async (provider: string) => {
    if (!confirm(`${socialLabel(provider)} 연결을 해제하시겠습니까?`)) return;
    try {
      const res = await apiFetch(`${API_BASE}/auth/social/${provider}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.message || '해제 실패');
      }
      fetchIamData();
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleFindAddress = async () => {
    try {
      const picked = await openPostcodeSearch();
      // 그냥 닫은 경우다. 적어 두던 상세 주소를 지우지 않는다.
      if (!picked) return;
      setProfile((p) => ({
        ...p,
        zipCode: picked.zonecode,
        address: picked.address,
        addressCountry: 'KR',
        addressCity: '',
        addressState: '',
      }));
    } catch (e) {
      alert(e instanceof Error ? e.message : '주소를 찾지 못했어요.');
    }
  };

  const handleRevokeGrant = async (clientId: string) => {
    if (!confirm('이 서비스의 연결을 해제하시겠습니까? 더 이상 로그인이 불가능할 수 있습니다.')) return;
    try {
      await apiFetch(`${API_BASE}/auth/grants/${clientId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      fetchIamData();
    } catch {
      alert('연결 해제 실패');
    }
  };

  const handleLogout = async () => {
    await logout();
    router.push('/login');
  };

  if (authLoading || !user) return null;

  return (
    <div className="min-h-screen bg-muted/40 pb-20">
      <PhoneChangeDialog phone={phoneToVerify} onClose={() => setPhoneToVerify(null)}
        onSuccess={async () => { setPhoneToVerify(null); await saveProfile(); }} />
      <header className="border-b bg-background sticky top-0 z-10">
        <div className="max-w-4xl mx-auto px-4 h-14 flex items-center justify-between">
          <div className="flex items-center gap-6">
            <span className="font-bold text-primary">파란대나무숲</span>
            <nav className="flex gap-4 text-sm">
              <Link href="/profile" className="text-foreground font-medium">프로필</Link>
              <Link href="/manage" className="text-muted-foreground hover:text-foreground">관리 콘솔</Link>
              <Link href="/alimtalk" className="text-muted-foreground hover:text-foreground">알림톡</Link>
            </nav>
          </div>
          <Button variant="ghost" size="sm" onClick={handleLogout}>로그아웃</Button>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-8 grid grid-cols-1 md:grid-cols-3 gap-6">
        {/* Left Col: Basic Info & Profile Edit */}
        <div className="md:col-span-2 space-y-6">
          <Card>
            <CardHeader>
              <CardTitle>내 프로필</CardTitle>
              <CardDescription>통합 회원 정보를 관리합니다. 연결된 모든 서비스에 적용됩니다.</CardDescription>
            </CardHeader>
            <CardContent>
              <form onSubmit={handleUpdateProfile} className="space-y-4">
                {profileSuccess && <Alert className="border-green-500 text-green-600"><AlertDescription>정보가 성공적으로 수정되었습니다.</AlertDescription></Alert>}
                {profileError && <Alert variant="destructive"><AlertDescription>{profileError}</AlertDescription></Alert>}

                <div className="flex items-center gap-4">
                  <div className="w-16 h-16 rounded-full bg-muted overflow-hidden flex items-center justify-center text-xl font-bold text-muted-foreground shrink-0">
                    {profile.profileImageUrl
                      ? <img src={profile.profileImageUrl} alt="프로필 사진" className="w-full h-full object-cover" />
                      : (profile.nickname || profile.name || '?').charAt(0)}
                  </div>
                  <div className="space-y-2 flex-1">
                    <Label htmlFor="profileImageUrl">프로필 사진 URL</Label>
                    <Input id="profileImageUrl" type="url" placeholder="https://example.com/photo.jpg" value={profile.profileImageUrl} onChange={(e) => setProfile({ ...profile, profileImageUrl: e.target.value })} />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="phone">전화번호</Label>
                  <div className="flex gap-2">
                    <select
                      aria-label="국가"
                      className="h-10 w-40 shrink-0 px-2 rounded-md border border-input bg-background text-sm"
                      value={country}
                      onChange={(e) => setCountry(e.target.value as CountryCode)}
                    >
                      {COUNTRY_OPTIONS.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.flag} {c.name} +{c.callingCode}
                        </option>
                      ))}
                    </select>
                    <Input
                      id="phone"
                      type="tel"
                      className="flex-1"
                      placeholder={country === DEFAULT_COUNTRY ? '010-1234-5678' : '전화번호'}
                      value={profile.phone}
                      onChange={(e) => setProfile({ ...profile, phone: e.target.value })}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="name">이름</Label>
                    <Input id="name" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="nickname">닉네임</Label>
                    <Input id="nickname" placeholder="닉네임" value={profile.nickname} onChange={(e) => setProfile({ ...profile, nickname: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="email">이메일</Label>
                    <Input id="email" type="email" value={profile.email} onChange={(e) => setProfile({ ...profile, email: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="birth">생년월일</Label>
                    <Input id="birth" type="date" value={profile.birthDate} onChange={(e) => setProfile({ ...profile, birthDate: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label>성별</Label>
                    <div className="flex gap-4 h-10 items-center">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="radio" name="gender" value="M" checked={profile.gender === 'M'} onChange={(e) => setProfile({ ...profile, gender: e.target.value })} /> 남성
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="radio" name="gender" value="F" checked={profile.gender === 'F'} onChange={(e) => setProfile({ ...profile, gender: e.target.value })} /> 여성
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="radio" name="gender" value="U" checked={profile.gender === 'U'} onChange={(e) => setProfile({ ...profile, gender: e.target.value })} /> 선택안함
                      </label>
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Label>주소</Label>
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-auto p-0 text-xs underline text-muted-foreground"
                      onClick={() => {
                        // 입력 방식을 바꾸면 앞서 넣은 주소는 형식이 달라 남겨 둘 수 없다.
                        setOverseasAddress((v) => !v);
                        setOverseasComplete(true);
                        setProfile((p) => ({
                          ...p,
                          zipCode: '',
                          address: '',
                          detailAddress: '',
                          addressCountry: '',
                          addressCity: '',
                          addressState: '',
                        }));
                      }}
                    >
                      {overseasAddress ? '국내 주소 입력하기' : '해외 주소 입력하기'}
                    </Button>
                  </div>

                  {overseasAddress ? (
                    <StripeAddressField
                      defaultValue={{
                        line1: profile.address,
                        line2: profile.detailAddress,
                        city: profile.addressCity,
                        state: profile.addressState,
                        postalCode: profile.zipCode,
                        country: profile.addressCountry,
                      }}
                      onChange={(addr: OverseasAddress, complete) => {
                        setOverseasComplete(complete);
                        setProfile((p) => ({
                          ...p,
                          address: addr.line1,
                          detailAddress: addr.line2,
                          addressCity: addr.city,
                          addressState: addr.state,
                          zipCode: addr.postalCode,
                          addressCountry: addr.country,
                        }));
                      }}
                    />
                  ) : (
                    <>
                      <div className="flex gap-2">
                        {/* 우편번호와 기본 주소는 검색으로만 채운다 — 손으로 적으면 표기가 제각각이 되고
                            5자리를 틀리면 배송이 안 간다. 상세 주소만 직접 적는다. */}
                        <Input placeholder="우편번호" className="w-24" value={profile.zipCode} readOnly />
                        <Input placeholder="주소 검색을 눌러 주세요" className="flex-1" value={profile.address} readOnly />
                        <Button type="button" variant="outline" onClick={handleFindAddress}>주소 검색</Button>
                      </div>
                      <Input placeholder="상세 주소 (동·호수 등)" value={profile.detailAddress} onChange={(e) => setProfile({ ...profile, detailAddress: e.target.value })} />
                    </>
                  )}
                </div>

                <div className="flex justify-end pt-2">
                  <Button type="submit" disabled={loading}>{loading ? '저장 중...' : '변경사항 저장'}</Button>
                </div>
              </form>
            </CardContent>
          </Card>

          {/* Connected Services (OauthGrant) */}
          <Card>
            <CardHeader>
              <CardTitle>연결된 서비스</CardTitle>
              <CardDescription>귀하의 정보에 접근을 허용한 외부 서비스 목록입니다.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {grants.length === 0 && <p className="text-sm text-muted-foreground text-center py-4">연결된 서비스가 없습니다.</p>}
              {grants.map((grant) => (
                <div key={grant.clientId} className="flex items-center justify-between p-4 border rounded-lg">
                  <div className="flex items-center gap-4">
                    <div className="w-10 h-10 bg-muted rounded-full flex items-center justify-center font-bold">
                      {grant.client.logoUrl ? <img src={grant.client.logoUrl} className="w-full h-full rounded-full" /> : grant.client.clientName[0]}
                    </div>
                    <div>
                      <p className="font-semibold">{grant.client.clientName}</p>
                      <div className="flex gap-1 mt-1">
                        {grant.grantedScopes.map(s => <Badge key={s} variant="secondary" className="text-[10px]" title={scopeDetail(s)}>{scopeLabel(s)}</Badge>)}
                      </div>
                    </div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => handleRevokeGrant(grant.clientId)}>연결 해제</Button>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>

        {/* Right Col: Login methods & account information */}
        <div className="space-y-6">
          <EmailLoginSettings loginEmail={user.loginEmail} contactEmail={user.email} onChanged={refresh} />
          <Card>
            <CardHeader>
              <CardTitle>소셜 로그인</CardTitle>
              <CardDescription>연결한 계정으로 로그인할 수 있습니다.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {socialNotice && (
                <Alert variant={socialNotice.ok ? 'default' : 'destructive'}>
                  <AlertDescription>{socialNotice.text}</AlertDescription>
                </Alert>
              )}
              {SOCIAL_PROVIDERS.map(({ id, label, linkable }) => {
                const linked = socialAccounts.some(account => account.provider === id);
                return (
                  <div key={id} className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold ${linked ? 'bg-primary text-white' : 'bg-muted text-muted-foreground'}`}>
                        {label[0]}
                      </div>
                      <div>
                        <p className="text-sm font-medium">{label}</p>
                        <p className="text-xs text-muted-foreground">
                          {linked ? '연결됨' : linkable ? '연결 안 됨' : '앱에서 애플로 로그인하면 연결됩니다'}
                        </p>
                      </div>
                    </div>
                    {linked ? (
                      <Button variant="ghost" size="sm" className="text-xs text-destructive" onClick={() => handleUnlinkSocial(id)}>해제</Button>
                    ) : linkable ? (
                      <Button variant="outline" size="sm" className="text-xs" onClick={() => handleLinkSocial(id)}>연결</Button>
                    ) : null}
                  </div>
                );
              })}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>계정 정보</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">가입일</span>
                <span>{new Date(user.createdAt).toLocaleDateString()}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">ID</span>
                <span className="text-[10px] font-mono">{user.id}</span>
              </div>
              <Separator className="my-2" />
              <Link href="/profile/consents" className="block text-center text-xs text-muted-foreground hover:text-foreground">
                마케팅 수신 설정
              </Link>
              <Link href="/profile/withdraw" className="block text-center text-xs text-muted-foreground hover:text-destructive">
                회원 탈퇴
              </Link>
            </CardContent>
          </Card>
        </div>
      </main>
    </div>
  );
}
