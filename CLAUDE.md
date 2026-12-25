# 파란대나무숲 API 플랫폼 (pds-monorepo)

여러 자체 서비스가 공용으로 쓰는 중앙 API 플랫폼. NestJS API + Next.js 관리웹 모노레포(turbo).

## 구조

- `apps/api` — NestJS (**ESM**), 포트 10151. 주요 모듈: `users`(프로필·결제), `auth`, `legal`(약관·마케팅 수신 동의), `admin`(API 키), `alimtalk`, `mail`, `audit`, `common`(가드·유틸), `migrations`
- `apps/web` — Next.js 15, 포트 10150. `/api/*`를 API(10151)로 리버스프록시(`next.config.ts` rewrites). 브라우저는 항상 상대경로 `/api/*` 호출
- 운영: **단일 이미지**(api+web 동시 구동, `Dockerfile`+`docker-entrypoint.sh`) → `./build.sh`로 GHCR push → Coolify 배포. 공개 도메인 `https://platform.bbforest.net` (Cloudflare → Caddy → web 10150 → rewrite → api 10151)
- env는 **Doppler**(`api-platform` 프로젝트, prd/stg/dev). 컨테이너는 `doppler run`으로 부팅 시 주입. 컨벤션: API용 `API_` 접두사, web 클라이언트용 `NEXT_PUBLIC_`
- DB: PostgreSQL(PostGIS). TypeORM 마이그레이션 `apps/api/src/migrations/`, **부팅 시 자동 실행**(`migrationsRun: true`, each 트랜잭션)

## 인증 모델

`/profile/*`는 `ApiKeyOrSessionGuard`: **① Bearer API 키**(회원 본인 발급, `req.userId` = 키 소유자) 또는 **② 사용자 JWT/세션쿠키**(`req.userId` = 본인). 모든 결제·자원 접근은 이 userId 기준으로 귀속·권한검사.

### 회원별 API 권한 — `api_service_grants` (2026-12-23)

플랫폼은 로그인(SSO)과 개발자용 API 를 겸한다. **회원이라는 것과 API 를 쓸 수 있다는 것은 다르다** — 예전엔 로그인만 하면 알림톡·판매자·웹훅이 열렸고, 키의 `allowedServices` 를 회원이 스스로 켤 수 있었으며, 구매자가 자기 Stripe 결제를 스스로 환불할 수 있었다. 나중에 일반 회원에게도 API 를 열 계획이라 역할(role)이 아니라 회원별 권한으로 가른다.

- 열리는 조건은 **키에 켜져 있고(`allowedServices`, 회원이 고름) + 회원에게 열려 있을 것(`api_service_grants`, 관리자만 고침)** 둘 다다. 권한을 거두면 이미 발급된 키도 바로 막힌다. 탈퇴·차단된 회원과 소유자 없는 키도 막힌다. 판정은 `common/utils/service-grant.util.ts` 하나
- 세션으로 부를 때도 `@Service(...)` 가 붙은 곳은 같은 권한을 본다. 회원이면 누구나 쓰는 기능(내 정보·내 카드·내 결제 내역)에만 **`@MemberSession()`** 을 붙인다. 🔴 새 API 에 이걸 붙이는 것은 «전 회원에게 공개»라는 뜻이다 — 돈·발송·남의 데이터가 걸린 곳에는 붙이지 않는다
- **기본 닫힘**: `@Service` 가 없는 곳은 API 키로 열리지 않는다. 관리 기능(`/auth/clients`, `/auth/api-grants`)과 API 키 관리는 `JwtAuthGuard`(세션 쿠키 전용, SSO 토큰 거부)만 쓴다
- 권한 부족은 **403** 이다. 401 로 답하면 웹의 `apiFetch` 가 로그아웃으로 다룬다
- 관리: 관리 콘솔 `/manage` «회원별 API 권한» ↔ `GET/PUT /auth/api-grants`(ADMIN, `admin/api-grants.controller.ts`, PUT 은 목록 전체를 맞춘다). 본인 것은 `GET /profile/api-services`
- 마이그레이션 1800 이 기존 키에 켜져 있던 서비스를 소유자 권한으로 옮긴다
- ⚠️ 일반 회원에게 실제로 열기 전에 더 필요한 것: 신청 화면, 호출량·발송 한도, 메일 발신 도메인 인증, 서비스별 분리(지금 웹훅·메일 콜백은 소유자 단위)
- 검증: `node scripts/verify-api-grants.mjs`(격리 Docker PostgreSQL·Redis 에 AppModule 전체를 띄운다 — 부팅·DI·엔티티 등록까지 함께 걸린다)

### 통합 로그인(SSO/IdP) — `auth` 모듈

플랫폼이 다른 서비스들의 **OAuth2 authorization code 기반 IdP** 역할을 한다 (OIDC 유사, 표준 완전 준수는 아님):

- 엔드포인트: `GET /auth/authorize`(미로그인 시 web `/login`으로 리다이렉트) → `POST /auth/token`(code 교환, `client_secret` 필수, **redirect_uri 불일치 시 거부**) → `GET /auth/userinfo`. `id_token` 발급, scope별 클레임(profile/email/phone/address). 토큰 응답에는 **camelCase(`accessToken` 등)와 표준 snake_case(`access_token`·`id_token`·`token_type`·`expires_in`)가 같은 값으로 함께** 들어 있다 — 자체 연동 서비스는 camelCase 를 읽고, 기성 OIDC 클라이언트는 snake_case 를 읽는다(아래 «기성 OIDC 클라이언트»)
- Swagger(`/docs`)에는 **SSO 4개**(authorize/token/userinfo/client/:clientId, 태그 '통합 로그인(SSO)')만 노출. 자체 로그인(소셜/세션)은 `@ApiExcludeEndpoint`로 개별 제외
- 클라이언트 = `oauth_clients` 테이블: `redirectUris`, `allowedScopes`, 로그인 UI 브랜딩(`logoUrl`/`primaryColor`/`themeConfig`), `autoGrant`(내부 서비스 동의 생략). 사용자별 동의 이력은 `oauth_grants`
- 서비스 로고(2026-12-25): 화면은 `components/service-logo.tsx` 하나로 그리고 주소는 `GET /auth/client/:clientId/logo` 가 고른다 — 등록한 `logoUrl` → 서비스 홈페이지의 파비콘 → 파란대나무숲 CI(`/favicon.svg`). 파비콘은 `auth/service-icon.util.ts` 가 콜백 주소의 origin 에서 찾아 실제 그림인지 확인하고 하루 기억한다(못 찾으면 10분). 새 서비스는 아무것도 넣지 않아도 된다. 검증은 `verify-oidc.mjs`
- 서비스 회원 조회: `GET /sso/members`는 서버의 `Authorization: Basic base64(clientId:clientSecret)`로 자기 서비스의 ACTIVE 동의 계정만 조회한다. 이름·전화·이메일 검색, 최신 홈페이지 최초 로그인 순, 페이지당 최대 100명. `GET /sso/members/:id`는 같은 인증·동의 조건으로 회원 기본정보, 닉네임·생년월일, 전화번호 확인 여부, 계정 주소를 조회한다. 다른 서비스 회원과 철회한 동의는 404이며 CI·결제 고객 ID·수령 비밀키 등은 반환하지 않는다. 연락처와 검색은 계정별 동의 scope를 따르며 계정 생성일과 서비스 최초 로그인일을 구분한다. 관리자 UI를 가진 서비스는 자체 관리자 인증을 먼저 확인해야 한다. 응답은 `private, no-store`, Swagger에는 노출하지 않는다. 검증: `node scripts/verify-sso-members.mjs` (`MEMBERS_TEST_PGLITE`로 외부 PGlite 설치 경로 지정 가능).
- 토큰 교환 로그인(2026-12-22): `POST /sso/social-login`(서비스 Basic 인증, `sso-social-login.controller.ts` + `social-token.service.ts`). 앱-앱 로그인은 네이티브 SDK 가 앱 안에서 끝내 `/auth/authorize` 를 탈 수 없으므로, 서비스 서버가 앱에서 받은 제공자 토큰(`{ provider, accessToken }`, 애플은 `{ provider: 'apple', idToken, name? }`)을 넘기면 제공자에 확인한 뒤 브라우저 로그인과 **같은 회원 규칙**(`findOrCreateSocialUser`)으로 회원을 찾거나 만들고 `{ sub, ...동의 범위 프로필 }`을 돌려준다. 플랫폼 토큰은 내주지 않는다(서비스가 `sub` 로 자기 세션을 만든다). 동의 화면을 띄울 자리가 없어 `autoGrant` 클라이언트만 쓸 수 있고(아니면 403), 동의 기록은 `allowedScopes` 전체로 남긴다. 🔴 **토큰이 우리 앱에 발급된 것인지 먼저 본다** — 구글 회원 번호는 계정 단위, 애플은 팀 단위라 남의 앱 토큰도 같은 회원을 가리킨다. 허용 목록은 env 이고 비어 있으면 통과가 아니라 503 으로 거부한다: `API_KAKAO_APP_ID`(콘솔의 숫자 앱 ID), `API_GOOGLE_TOKEN_AUDIENCES`(앱별 클라이언트 ID, `API_GOOGLE_CLIENT_ID` 는 자동 포함), `API_APPLE_CLIENT_IDS`(앱 번들 ID) — 모두 쉼표로 여러 개. 네이버는 발급 대상을 알려 주는 API 가 없다(회원 번호가 애플리케이션마다 달라 남의 앱 토큰은 우리 회원과 이어지지 않는다). 애플은 이 경로로만 로그인된다(웹 로그인 화면에는 없다). 🔴 애플 토큰 검증은 모듈의 `JwtService` 가 아니라 전용 인스턴스를 쓴다 — 모듈 것은 플랫폼 비밀키가 기본값이라 `publicKey` 를 넘겨도 RS256 검증이 전부 실패한다. 서비스 인증은 `/sso/members` 와 같은 `service-client-auth.ts`. 검증: `node scripts/verify-sso-social-login.mjs`(제공자 응답은 axios 어댑터로 대체, DB·네트워크 없음).
- 소셜 토큰으로 회원 조회만(2026-12-23): `POST /sso/social-login/resolve`. 인증·`autoGrant`·본문·토큰 검증은 `POST /sso/social-login` 과 같지만 **아무것도 쓰지 않고** `{ sub }` 만 준다. 연결된 회원이 없거나 이 서비스에 ACTIVE 동의가 없으면(다른 서비스에만 가입·철회) 똑같이 `{ sub: null }` 이고, 이메일·CI·전화가 겹쳐도 알려 주지 않는다. 비활성 회원은 401. 검증은 `verify-sso-social-login.mjs`.
- 햅삐 회원 일괄 이관(2026-12-23): `apps/api/scripts/import-hapbbi-members.mjs`(`pg`·node 내장만 쓰는 단일 파일, 운영 이미지에는 없어 복사해 넣고 실행). `--client-id` 필수, 기본은 READ ONLY 미리보기, `--apply` 때만 한 트랜잭션으로 쓴다. 사람별로 linked/match/create/review 를 내며 **review 는 쓰지 않는다**(이메일·CI·전화 일치만으로 잇지 않는다). 이관 표식은 `users.metadata.memberImports`(source·batchId·externalId) — 재실행 때 소셜 없는 회원을 찾는 열쇠이자 되돌리기 기준이라 지우지 않는다. 실행법·되돌리기 조건은 파일 머리 주석. 검증: `node scripts/verify-import-hapbbi-members.mjs`(격리 Docker PostgreSQL·실제 마이그레이션).
- 소셜 계정 추가 연결(2026-12-22): 소셜 계정은 로그인할 때 기존 회원에 자동으로 붙지 않고(이메일·CI·전화가 겹치면 거절), **로그인한 뒤 내 정보 화면에서만** 잇는다. 웹이 `POST /auth/social/link/:provider`(세션 필요)로 5분짜리 표식 쿠키 `social_link` 를 받고 평소 소셜 로그인 주소로 이동하면, 콜백의 `handleSocialLink` 가 표식을 보고 로그인 대신 `linkSocialAccount` 로 잇고 `/profile?social_linked=…|social_error=…` 로 돌려보낸다(세션을 새로 내주지 않는다). 이미 다른 회원의 수단이면 거절하고 옮기지 않으며, 같은 종류는 회원당 하나다. 🔴 표식에는 `sub` 를 넣지 않는다 — 같은 비밀키로 서명해서 `sub` 가 있으면 세션 토큰으로 통한다. 표식의 수단이 다르거나 위조됐거나 브라우저가 다른 회원으로 바뀌었으면 평소 로그인으로 넘어가고, 로그아웃이 표식을 지운다. 내 정보 화면은 등록할 수 있는 수단 전부(`SOCIAL_PROVIDERS`: 카카오·네이버·구글·애플)를 연결 여부와 함께 보여 주며, 애플은 웹 인증 흐름이 없어 연결 버튼이 없다(앱 로그인으로만 생긴다). 검증: `node scripts/verify-social-link.mjs`. 서비스 서버용 같은 기능은 `POST /sso/social-login/link`(`{ sub, provider, accessToken | idToken }`, 서비스 Basic 인증) — 서비스가 자기 화면에서 로그인시킨 회원에게 수단을 붙인다. 그 서비스에 동의가 살아 있는 회원이 아니면 404, `autoGrant` 가 아니면 403, 규칙은 웹 연결과 같다(다른 회원의 수단 409). 애플은 이 경로로만 기존 회원에 붙는다. 짝이 되는 해제는 `POST /sso/social-login/unlink`(`{ sub, provider }`) — 내 정보 화면의 해제와 같은 `unlinkSocialAccount` 라 마지막 로그인 수단이면 400 이다. 검증은 `verify-sso-social-login.mjs` 에 함께 있다.
- 클라이언트 관리: 관리 콘솔 `/manage`의 SSO 섹션(**ADMIN role 전용**, `user.roles` 기준) ↔ API `/auth/clients` CRUD+시크릿 재발급(`sso-admin.controller.ts`, `JwtAuthGuard`+`RolesGuard`, 문서 미노출. API 키로는 열지 않는다). 🔴 AdminJS 관리자 패널(`/skyeon15`)은 2026-12-23 삭제했다 — Nest 전역 가드가 AdminJS 라우터에는 걸리지 않아 로그인 없이 인터넷에 열려 있었다. 다시 들이지 않는다. 회원 상태·역할 변경은 화면이 없고 DB 에서 직접 한다
- 로그인 수단: 소셜 3종 + **Resend 이메일 일회용 코드** + **국내 휴대폰 문자 코드**(아래 «문자 로그인»). 신규 이메일은 가입 가능하고, 기존 계정은 로그인 상태에서 이메일 소유를 인증해 연결한다. `users.loginEmail`은 수정 가능한 연락처 `email`과 별개이며 자동 연결/백필 금지. 프로필에서 연결·변경·해제 가능. 마지막 로그인 수단은 해제 불가. 이메일 세션은 `refresh_tokens.sessionExpiresAt`으로 1시간 절대 만료하며 쿠키는 세션 쿠키다. 코드 5분/5회/1회용, Redis Lua 원자 처리·장애 시 거부, HMAC 저장, 브라우저·용도·사용자 바인딩. 인증 메일은 `mail` 모듈의 발송처(`MAIL_PROVIDER`)로 바로 보내며 기록에 남기지 않는다(아래 «메일 발송»). `API_RESEND_API_KEY`, `API_MAIL_FROM`(없으면 `API_RESEND_FROM`), `API_EMAIL_OTP_SECRET`은 Doppler에서 관리. 검증: `node scripts/verify-email-login.mjs` (격리 Docker PostgreSQL/Redis, 메일 대체 응답).
- 사람 확인(Cloudflare Turnstile, `auth/turnstile.util.ts`, 2026-12-23): 인증코드 메일을 보내기 전(`POST /auth/email/request`·`/link/request`)에 `body.turnstileToken` 을 Cloudflare 에 물어 확인한다. 한도 차감보다 먼저 보고, 호스트(`API_WEB_URL`)와 용도(`email-login`/`email-link`)까지 맞아야 한다. 키는 Doppler prd 의 `API_TURNSTILE_SITE_KEY`·`API_TURNSTILE_SECRET_KEY`(Cloudflare 위젯 `platform-bbforest`)이며 둘 다 있어야 켜진다(로컬은 비워 두면 꺼짐). 공개키는 `GET /auth/email/status` 의 `turnstileSiteKey` 로 화면에 내려주므로 빌드 인자가 필요 없다. 🔴 Cloudflare 에 물어볼 수 없으면 503 으로 거부한다(소셜 로그인은 영향 없음). 끄려면 두 키를 비우고 재시작한다. 화면은 `components/email-code-form.tsx`(토큰은 1회용이라 요청마다 새로 받는다)
- 접속자 IP(`common/utils/client-ip.util.ts`, 2026-12-23): `main.ts` 의 `clientIpMiddleware` 가 `CF-Connecting-IP` 로 `X-Forwarded-For` 를 덮어써 `req.ip`·`@Ip()`·접속 로그가 모두 실제 접속자 IP 를 쓴다. 🔴 `X-Forwarded-For` 맨 앞 값은 접속자가 적어 보낼 수 있으니 직접 읽지 않는다. 이 헤더를 믿는 근거는 원본 서버(a1-3 Caddy)가 Cloudflare 를 거치지 않은 요청을 403 으로 막는 것이다 — 그 차단을 풀면 위조할 수 있게 된다. 횟수 제한 키는 `rateLimitIp`(IPv6 은 /64 로 묶음)를 쓴다. 두 항목 검증은 `verify-email-login.mjs`, 화면은 `verify-email-login-ui.mjs`
- 문자 로그인(2026-12-24, `sms-auth.controller.ts`·`sms-auth.service.ts`): `GET /auth/sms/status`·`POST /auth/sms/request`·`/verify`. **선택** 수단이며, 그 번호가 적힌 계정이 하나도 없으면 새로 가입시킨다(`phoneVerified = true`, 이름 등은 `/register` 가 받는다). 코드 처리(5분·5회·1회용·HMAC·브라우저 묶음·Redis 장애 시 거부)는 이메일과 함께 `one-time-code.ts` 의 `OneTimeCodes` 를 쓴다
  - 회원은 코드가 맞은 뒤에만 찾는다(`AuthService.createPhoneSession` → `lockPhoneOwners`·`resolvePhoneMember`, 서비스 서버용과 공용). `users.phone` 에 유니크 제약이 없어 번호 단위 advisory lock 으로 문자 가입끼리의 중복을 막는다. 대상은 `isPhoneTrusted` — `phoneVerified = true` 이거나, 햅삐 이관이 **만든** 회원(`metadata.memberImports` 의 `source: hapbbi`·`action: create`)이면서 이관 뒤 번호를 바꾸지 않은 회원. 번호를 바꾸면 `updateProfile` 이 `metadata.phoneChangedAt` 을 남긴다(이관 표식은 되돌리기 기준이라 지우지 않는다). 🔴 본인이 적은 미확인 번호를 대상에 넣지 않는다 — 번호를 잘못 적은 계정에 그 번호 주인이 들어간다
  - 활성 대상이 1명이면 로그인하고 `phoneVerified` 를 올린다. 2명 이상 409, 0명이면 가입, 미확인 번호의 계정만 있으면 404(가입도 안 시킨다), 정지·탈퇴 401. ADMIN 도 들어온다(2026-12-24 사용자 결정, 그 전엔 유심 탈취 대비로 403). 발송 응답은 회원 상태와 무관하게 같다
  - 세션은 이메일과 같은 1시간이다. 갱신은 `loginEmail` 이나 확인된 번호가 있어야 된다. **이미 적힌 번호는 누구든 새 번호를 문자로 확인해야 바뀐다** — `PATCH /auth/me` 가 409 `PHONE_VERIFICATION_REQUIRED`(해외 번호는 400)로 전체 저장을 거절하고, 웹(`/register`·내 정보)이 `PhoneChangeDialog` 로 `POST /auth/sms/link/request`·`/link/verify`(`changeVerifiedPhone`)를 거친 뒤 다시 저장한다. 비어 있던 번호를 처음 적는 것만 확인 없이 받는다(미확인으로 저장). «마지막 로그인 수단» 판정에는 문자를 세지 않는다
  - 한도: 번호당 60초 간격·시간 5건·하루 10건, 접속자당 시간 20건, 전체 시간 `API_SMS_OTP_HOURLY_LIMIT`(기본 100). 사람 확인 용도는 `sms-login`
  - 발송은 `AligoProvider.sendSms`. `API_ALIGO_API_KEY`·`API_ALIGO_USER_ID` 가 없으면 꺼지고 로그인 화면의 버튼도 숨는다. 🔴 번호는 본문의 `loginPhone` 으로만 받고(요청 로그가 이 이름을 가린다) 외부 호출 로그는 `sensitiveBody` 로 본문을 뺀다
  - 검증: `node scripts/verify-sms-login.mjs`(격리 Docker·AppModule 전체·알리고 대역, 로그 검사·서비스 서버용 포함), 화면은 `verify-email-login-ui.mjs`
- 서비스 서버용 문자 로그인(2026-12-24, `sso-phone-login.controller.ts`): `POST /sso/phone-login/request`·`/verify`·`/signup`. `/login` 을 띄울 수 없는 앱 화면용이며 서비스 Basic 인증 + `autoGrant` 필수, 세션·토큰은 내주지 않는다. 코드·한도·회원 규칙은 웹 문자 로그인과 같은 코드다
  - 코드 용도는 `sso:<clientId>` 라 다른 서비스·웹 로그인의 코드와 섞이지 않는다. 문구 앞머리는 `clientName`(23바이트까지). 사람 확인은 서비스가 하고, 한도는 서비스가 넘긴 `clientIp` 로 센다(없거나 IP 가 아니면 400)
  - `verify`: 회원이면 `{ sub, …동의 범위 프로필 }`(동의 기록은 `/sso/social-login` 과 같다), 번호가 적힌 계정이 없으면 `{ sub: null, signupTicket }`(10분·1회용·이 서비스와 번호에 묶임), 미확인 번호의 계정만 있으면 409 `ACCOUNT_EXISTS` + `methods`
  - `signup`: `{ signupTicket, name, birthDate? }`. 입력을 확인한 뒤 표를 쓴다. 그 사이 번호가 등록됐으면 409. 🔴 `email` 은 받아도 저장하지 않는다 — 미확인 값인데 `users.email` 은 id_token 식별·이메일로 권한 지정·가입 중복 거절의 근거다
  - 🔴 요청뿐 아니라 **응답 본문도 로그에 남는다**. 비밀값이 든 응답을 새로 만들면 `app.module.ts` redact 에 `res.body.*` 도 넣는다
- 공동 로그아웃(2026-12-24): `GET /auth/logout?client_id=&post_logout_redirect_uri=&state=`. 플랫폼 세션을 끝내고 되돌려보낸다(세션이 없어도). 돌아갈 주소는 그 클라이언트 `redirectUris` 중 하나와 **origin 이 같아야** 하며(`post-logout-redirect.util.ts`, http(s)만·사용자정보 금지) 아니면 400 이고 세션도 그대로다. discovery 의 `end_session_endpoint`. 검증은 `verify-oidc.mjs`
- PG 심사용 계정: `API_REVIEW_LOGIN_EMAIL`의 주소 하나만 `API_REVIEW_LOGIN_CODE`(숫자 6자리) 고정 코드로 로그인한다(심사자는 메일함을 못 본다). 로그인 용도에만 적용하고 이메일 연결에는 메일 코드를 그대로 요구한다. 메일은 보내지 않으며 발송·검증 한도, 5회 시도, 브라우저 바인딩, 1시간 세션은 그대로다. 둘 중 하나를 비우거나 형식이 틀리면 꺼진다. 심사가 끝나면 Doppler에서 비운다. 서비스 관리자 권한을 주지 않는다.
- 소셜 로그인은 인증된 `(provider, providerUserId)`로만 사용자를 찾는다. 기존 세션이나 이메일·CI 일치로 새 소셜 계정을 기존 사용자에게 연결하지 않는다. 이미 저장된 연결은 계속 로그인에 사용하며, 처음 인증한 소셜 계정은 신규 가입한다. 이메일·CI·**전화번호**(2026-12-24, 직접 입력한 미확인 번호 포함)가 기존 사용자와 같으면 가입시키지 않는다 — 토큰 교환은 400(`code: ACCOUNT_EXISTS`, `methods`), 브라우저는 시작한 로그인 화면으로 돌아가 `social_error=exists&methods=…` 로 전에 쓰던 수단을 안내한다. 프로필에는 저장된 로그인 계정 조회·해제만 제공한다. 검증: `node scripts/verify-social-login.mjs`.
- 소셜 로그인 `state`(`auth/social-state.util.ts`, 2026-12-23): 시작할 때 무작위 state 와 돌아갈 주소를 10분짜리 서명 쿠키 `social_state` 에 묶고, 콜백은 쿠키와 맞을 때만 로그인시킨다. 아니면 `social_error=expired` 를 붙여 시작한 로그인 화면으로 돌려보낸다(쿠키는 1시간 남아 SSO 파라미터를 되찾는 데만 쓴다. 쿠키도 없으면 `/login`). 🔴 돌아갈 주소를 제공자 state 나 콜백 쿼리에 싣지 않는다(로그인 CSRF·외부 이동). 목적지는 플랫폼 자신의 주소만 된다. ⚠️ 시작한 브라우저와 돌아온 브라우저가 다르면 다시 로그인해야 한다. 검증: `node scripts/verify-kakao-login.mjs`.
- 계정 상태: `users.status`가 `ACTIVE`가 아니면(`WITHDRAWN` 탈퇴·`BLOCKED` 차단) 새 토큰을 하나도 내주지 않는다. 이메일 로그인·소셜 로그인(기존 연결)·`/auth/authorize`·`/auth/token`·세션 갱신·SSO 리프레시가 모두 `assertActive`로 401을 낸다. 이미 나간 액세스 토큰(15분)은 만료까지 유효하므로 즉시 끊으려면 `refresh_tokens`도 지운다. 검증: `verify-social-login.mjs`에 탈퇴·차단 케이스 포함.
- 회원 탈퇴(`users/account-withdrawal.service.ts`, 2026-12-10): 웹 `/profile/withdraw` → `GET/POST /auth/me/withdrawal`(브라우저 세션만). 진행 중 주문·포인트가 있어도 막지 않고 화면에서 알린다. 계정 행은 지우지 않고 개인정보 칸을 비운다(이름 «탈퇴한 회원»). 이름·메일·전화는 **언제나** `withdrawn_user_archives`에 5년 분리보관한다(플랫폼은 연동 서비스의 주문을 모르므로 «결제 기록 없음»으로 파기하지 않는다, 2026-12-10 사용자 결정). `reason` 은 플랫폼 결제 기록(`payment_transactions.userId` 또는 `externalUserId`)이 있으면 `payment_records`, 없으면 `service_records`. 결제 기록이 있으면 Stripe Customer 를 남기고, 없으면 Customer 는 지운다. 토큰·소셜 연결은 지우고, 카드는 비활성화 후 PG에서도 삭제(실패는 로그만), 동의(`oauth_grants`)는 REVOKED 로 남긴다(어느 서비스 회원이었는지 알아야 통지할 수 있다). 판매자·API 키·웹훅·서비스 관리자·ADMIN/DEVELOPER 계정은 본인 탈퇴를 막는다. DB 에서 상태만 `WITHDRAWN` 으로 바꾼 계정(`withdrawnAt` 없음)은 6시간 주기 점검이 (계정 병합으로 WITHDRAWN 이 된 옛 계정, 즉 `metadata.mergedIntoUserId` 가 있는 계정은 빼고) 같은 처리로 마무리하고, 같은 점검이 기한 지난 분리보관을 파기한다. 연동 서비스는 `GET /sso/members/withdrawn?after=&limit=`(서비스 Basic 인증, 커서 = `withdrawnAt_id`)로 탈퇴자를 가져가 자기 데이터를 정리한다. 검증: `node scripts/verify-account-withdrawal.mjs`(격리 Docker PostgreSQL·실제 마이그레이션·PG 대체).
- **미구현**: PKCE — 클라이언트는 secret 보관 가능한 confidential(백엔드)이어야 함

#### 기성 OIDC 클라이언트(Cloudflare Access 등) — id_token 은 RS256 + JWKS (2026-12-23)

Cloudflare Access 의 Generic OIDC IdP 로 이 SSO 를 붙일 수 있게 표준에 어긋나던 곳을 맞췄다. 기존 연동 서비스가 읽는 것은 하나도 빼지 않았다(전부 덧붙임).

- **id_token 서명은 RS256**(`id-token-key.service.ts`). 개인키는 env `API_OIDC_PRIVATE_KEY`(RSA PEM. 한 줄로 넣을 수 있게 `\n` 표기와 base64 로 감싼 PEM 도 받는다), 공개키는 `GET /auth/jwks`(`kid` = RFC 7638 지문, `alg: RS256`, `use: sig`). 액세스 토큰·세션 토큰은 종전대로 HS256(`API_JWT_SECRET`)이다 — 플랫폼만 검증하는 토큰이라 공개키가 필요 없다
  - 🔴 **env 가 없거나 읽을 수 없으면 종전처럼 HS256 으로 서명하고 JWKS 는 빈 목록**이다(부팅은 된다, 로그에 경고·오류 한 줄). 부팅 때 열쇠를 임의로 만들지 않는다 — 재시작마다 공개키가 바뀌어 공개키를 캐시한 쪽의 로그인이 조용히 깨진다
  - 🔴 HS256 id_token 은 `{ sub }` 가 있고 `typ` 이 없어 **세션 토큰으로 통한다**(쿠키에 실으면 `/auth/me` 가 열린다). RS256 이면 플랫폼 비밀키로 검증되지 않아 막힌다 — 운영에는 개인키를 반드시 넣는다
  - 🔴 서명은 모듈의 `JwtService` 가 아니라 전용 인스턴스로 한다(모듈 것은 비밀키가 먼저 잡힌다. 애플 토큰 검증과 같은 함정)
  - 열쇠를 바꾸면 `kid` 가 바뀐다. 옛 공개키를 함께 내주는 장치는 없으므로 바꾼 직후 1시간(id_token 수명) 안에 발급된 토큰은 검증되지 않는다 — 자체 연동 서비스는 서명을 검증하지 않아 영향이 없고, Cloudflare 는 로그인 순간에만 검증한다
- `iss` 는 `oidcIssuer()` = env `API_OIDC_ISSUER`, 없으면 `{API_WEB_URL}/api`(운영 `https://platform.bbforest.net/api`). 예전 고정값 `https://gaon.bbforest.net` 은 죽은 주소였다. discovery 는 `GET /.well-known/openid-configuration`(공개 주소로는 `{iss}/.well-known/openid-configuration`), `oidc-discovery.controller.ts`
- `POST /auth/token` 은 **200** 으로 답한다(`@HttpCode(200)`). Nest 기본값 201 이면 Cloudflare Access 가 토큰 응답을 받고도 «Failed to fetch user/group information from the identity provider» 로 로그인을 끊는다(2026-12-23 운영에서 실측 — 200 으로 바꾸자 통과)
- `POST /auth/token`: 본문은 JSON·`application/x-www-form-urlencoded` 둘 다, 클라이언트 인증은 본문(`client_id`·`client_secret`) 또는 `Authorization: Basic`(본문이 우선)
- `GET /auth/authorize`: `nonce` 를 받으면 id_token 의 `nonce` 로 돌려준다(로그인·가입·동의 화면을 거쳐도 유지 — `apps/web/lib/auth-redirect.ts`). `state` 는 **인코딩해서** 돌려준다(예전엔 디코딩된 값을 그대로 붙여 `+`·`=`·`&` 가 든 state 가 깨졌다)
- 🔴 Cloudflare 는 userinfo 를 부르지 않고 **id_token 의 `email` 클레임으로 사용자를 식별**한다. scope 에 `email` 이 있어야 하고(클라이언트 `allowedScopes` 에도), `users.email` 이 비어 있는 회원은 로그인하지 못한다. `users.email` 은 본인이 고칠 수 있는 연락처라 **Cloudflare 정책을 이메일 값으로 걸면 안 된다** — 누가 통과하는지는 아래 통과 요건으로 플랫폼에서 정한다
- **로그인 통과 요건 `oauth_clients.requiredAccessOf`**: 서비스(clientId)를 적어 두면 **그 서비스에 접근 허용된 사람(관리자 `oauth_client_admins` 이거나 접근 허용 목록 `oauth_client_access` — userinfo 의 `hasServiceAccess` 와 같은 기준)만** 이 클라이언트로 로그인한다. 자체 권한 화면이 없는 기성 도구를 «저 서비스를 쓸 수 있는 사람만» 쓰게 하는 장치다(예: Paperclip 용 클라이언트에 `paran-marketing`). 검사는 `AuthService.assertClientAccess` 한 곳 — authorize(코드를 내주지 않고 web `/denied?client_id=` 안내 화면으로), 토큰 교환·갱신(403). 비어 있으면(기존 클라이언트 전부) 누구나 통과한다. 관리 콘솔 `/manage` SSO 섹션의 «로그인 통과 요건»에서 고른다. 처음엔 `requiredAdminOf`(관리자만, 마이그레이션 1796)였다가 접근 허용 기능이 생기며 새 컬럼으로 바꿨다(1798). 옛 컬럼은 무중단 배포 때문에 한 판 남겨 두었다가 1799 에서 지웠다 — 운영 코드가 읽는 컬럼은 이름 변경·삭제를 같은 배포에 넣지 말고 «새 컬럼 추가 → 다음 배포에서 옛 컬럼 삭제» 두 단계로 한다
- Cloudflare 에 넣는 값: Auth URL `{iss}/auth/authorize`, Token URL `{iss}/auth/token`, Certificate URL `{iss}/auth/jwks`, PKCE 끔, scope 기본값(`openid email profile`). 클라이언트의 `redirectUris` 는 `https://<팀 이름>.cloudflareaccess.com/cdn-cgi/access/callback`
- 검증: `node scripts/verify-oidc.mjs`(authorize → token → JWKS 로 id_token 서명 검증, 변조·남의 열쇠 거절, 통과 요건, HS256 폴백. DB·네트워크 없음)

#### 토큰 분리 — SSO 토큰은 세션이 아니다

예전엔 SSO 액세스 토큰과 브라우저 세션 토큰이 **둘 다 `{ sub }`** 여서 구분되지 않았다. 연동 서비스가
토큰 교환으로 받은 토큰을 `Cookie: access_token=...` 으로 붙이면 `/auth/me`·`/profile/*`(결제)가 그대로
열렸다 — scope 동의가 통째로 우회됐다.

- SSO 액세스 토큰에만 **`typ: 'sso'` · `aud`(clientId) · `scope`** 를 싣는다. 표식이 없으면 세션 토큰이다
- 쿠키 세션을 읽는 곳은 `isSessionToken()`(`common/utils/session-token.util.ts`)을 거친다 —
  컨트롤러의 `sessionUserId()`/`optionalSessionUserId()` 와 `ApiKeyOrSessionGuard` 두 군데뿐이다
  (쿠키 해석이 11곳에 복붙돼 있던 것을 헬퍼로 모았다. 만료 토큰이 500 대신 401 이 되는 것도 여기서 고쳤다 —
  웹의 자동 갱신은 401 에서만 동작한다)
- **리프레시 토큰도 갈라야 한다**: `refresh_tokens.clientId` 가 있으면 SSO 발급분이고
  `POST /auth/refresh`(세션 갱신)가 **거부**한다. 안 그러면 액세스 토큰 표식을 리프레시로 우회한다.
  연동 서비스는 만료 시 authorize 를 다시 태운다(SSO refresh 그랜트는 미구현)

#### userinfo — scope 반영 + 서비스 관리자

- `GET /auth/userinfo` 는 **토큰의 scope 만큼만** 내려준다. 예전엔 scope 를 무시하고 늘
  name/nickname/email/picture 를 줬고(동의 안 받은 이메일까지), 반대로 phone·address 는 동의를 받아도
  id_token 에만 있어 userinfo 로는 못 가져갔다. 지금은 `buildScopedClaims()` 를 id_token 과 공유한다
- **`isServiceAdmin`**: 그 사용자가 **토큰의 `aud` 서비스의 관리자**인지. 플랫폼 전체 ADMIN(`users.roles`)과
  별개다. 테이블 `oauth_client_admins`(clientId+userId 유니크). 지정은 플랫폼 ADMIN 만 —
  `/auth/clients/:id/admins` GET/POST/DELETE(`sso-admin.controller.ts`), 관리 콘솔은 `/manage` SSO 섹션의
  각 클라이언트 카드(`sso-client-admins.tsx`, 이메일로 추가). 서비스 자체 관리자 화면에서는 서버의
  서비스 인증으로 `PUT/DELETE /sso/members/:id/admin`을 호출해 ACTIVE 동의 회원의 해당 서비스 권한만 변경한다.
- **`hasServiceAccess`**(서비스별 접근 허용): «관리자는 아니지만 이 전산을 쓸 수 있는 사람». 전산(클라이언트)마다
  따로 준다(전 전산 공통 «직원» 그룹이 아니다). 값 = 그 서비스의 관리자 **또는** 접근 허용 목록
  `oauth_client_access`(clientId+userId 유니크, 관리자 테이블과 같은 모양)에 있음. userinfo 에만 싣는다(id_token 에는
  `isServiceAdmin` 도 없다). 관리자 지정과 경로가 짝을 이룬다 — 플랫폼 ADMIN 은 `/auth/clients/:id/access`
  GET/POST/DELETE, 서비스 서버는 `PUT/DELETE /sso/members/:id/access`(응답 `{ hasServiceAccess }` 는 관리자 포함
  실효값이라 관리자의 허용을 지워도 true), `GET /sso/members` 목록·상세에 회원별 `isServiceAdmin`·`hasServiceAccess`.
  - 🔴 **플랫폼은 막지 않는다.** `oauth_clients.requireApproval`(승인제)은 관리 콘솔 카드에 접근 허용 목록
    (`sso-client-admins.tsx` 의 `kind="access"`)을 보여줄지만 정하는 표시다. `/auth/authorize`·`/auth/token` 은
    그대로 통과시킨다 — 미허용 회원도 로그인은 되어야 서비스가 회원 목록에 띄우고 관리자가 허용할 수 있다.
    차단은 서비스가 `hasServiceAccess` 를 보고 한다. (플랫폼이 로그인 자체를 막는 `requiredAccessOf` 와 다른 장치다)
  - 🔴 **기본 닫힘.** `hasServiceAccess` 계산은 `requireApproval` 을 보지 않는다 — 꺼져 있어도 목록에 없으면 false 다.
    누구나 쓰는 서비스는 이 값을 무시하면 된다.
  - 접근 허용만 받은 계정은 운영 계정이 아니라 본인 탈퇴를 막지 않고, 탈퇴 때 허용 행을 지운다.
  - 검증: `verify-sso-members.mjs`(클레임 계산·PUT/DELETE 멱등성·다른 서비스 회원 404·기본 닫힘),
    `verify-account-withdrawal.mjs`(실제 마이그레이션·탈퇴 정리).

### 전화번호 — 기본은 연락처, 확인된 번호만 문자 로그인에 쓴다

전화번호는 프로필의 연락처 필드다. 예전의 문자 인증 로그인(`/auth/request-code`,
`/auth/verify-code`)과 프로필 번호 인증(`/auth/request-phone-code`, `/auth/verify-phone`)은 제거했고, 2026-12-24 에
선택 수단으로만 문자 로그인을 되살렸다(위 «문자 로그인»). 필수로 만들지 않는다. 인증 문자를 국내(알리고)로만 보낼 수 있어
해외 사용자가 가입을 못 끝내던 문제가 이 강등으로 함께 풀린다.

- **저장 형식**: 국내는 `01012345678`(알리고·PayApp이 국내 표기만 받는다), 해외는 E.164 `+14155550123`.
  즉 `+`로 시작하면 해외 번호다. 정규화·유효성은 `common/utils/phone.util.ts`의 `parsePhone` 한 곳에서만
  한다(libphonenumber-js). 웹은 `apps/web/lib/phone.ts`에서 같은 규칙으로 (국가, 국내표기) ↔ E.164를 오간다
- **수정**: 이미 적힌 번호를 바꾸려면 새 번호를 문자로 확인한다(위 «문자 로그인»의 `/auth/sms/link/*`). 문자를 국내로만
  보낼 수 있어 해외 번호로는 본인이 바꾸지 못한다(고객센터 안내). 비어 있던 번호를 처음 적는 것은 `PATCH /auth/me`가
  형식·중복만 보고 받으며 `users.phoneVerified = false`로 저장한다 — 막으면 해외 회원이 가입을 끝내지 못한다
- **`phoneVerified`**: 번호의 주인이 확인됐는지. **카카오·네이버가 넘겨준 번호와 문자로 확인한 번호만 true**이고 직접 입력은 false다.
  구글은 번호를 주지 않는다. 알림톡 발송·결제 귀속처럼 «주인이 확인된 번호»가 필요한 곳은 `phone` 유무가 아니라
  **이 컬럼**을 봐야 한다 — 미확인 번호로 알림톡을 쏘면 남의 번호로 가고 채널 제재로 이어진다
- `verification_codes` 테이블과 엔티티는 이전 전화 인증용으로 남아 있다. 이메일·문자 코드는 이 테이블을 재사용하지 않고 Redis에 HMAC/시도 횟수/TTL로 저장한다.
- 해외 문자인증을 SignalWire로 붙이는 안은 검토 후 보류했다(관리 부담 대비 실익 없음). 전화번호 강등으로 불필요해졌다

### 가입 필수/선택 항목

판정은 `apps/web/lib/profile.ts` 의 `REQUIRED_PROFILE_FIELDS` 하나뿐이고 **프론트에서만 강제된다**
(`PATCH /auth/me` 도 `GET /auth/authorize` 도 완성도를 보지 않는다).

- **필수**: 이름 · 닉네임 · 성별 · 생년월일 · 전화번호 · 이메일
  - 닉네임은 비워 두면 **서버가 이름으로 채운다**(`updateProfile`) — 여기서 안 채우면 게이트를 못 벗어난다
  - 성별은 `M`/`F`/`U`(선택안함). 카카오가 성별 미동의면 `U` 로 채워져 그대로 통과한다
- **선택**: 주소(+우편번호·도시·주) · 상세주소 · 회사
- `/privacy` 제2조의 수집 항목을 이 목록과 맞춰 두었다. **필수 항목을 바꾸면 방침 문서(`apps/api/legal/platform/privacy/`, 새 시행일 파일)도 같은 작업에서 고칠 것**
- `GET /auth/me` 는 엔티티가 아니라 `getMyProfile()` 화이트리스트를 내려준다 — `ci`·`stripeCustomerId`·`metadata` 제외

### 주소 — 국내는 다음 우편번호, 해외는 Stripe Address Element

`users`: `address`(도로명주소/line1) · `detailAddress`(동·호수/line2) · `zipCode` · **`addressCountry`(ISO-2) ·
`addressCity` · `addressState`**. 뒤 셋은 해외 주소용이다 — 국내 주소는 도로명주소 한 줄로 성립하지만
그 밖의 나라는 도시·주가 없으면 주소가 완성되지 않는다.

- **국내**: 다음 우편번호 검색(`lib/postcode.ts`). 손입력을 막고 `addressCountry='KR'`을 박는다
- **해외**: `register/_components/stripe-address-field.tsx` — **Stripe Address Element**. 이미 쓰는 Stripe.js라
  새 의존성이 없고 236개국 주소 형식·국가별 필수 항목 검증이 딸려 온다. 결제와 무관하게 단독 mount 하므로
  **`clientSecret` 이 필요 없다**(`<Elements stripe={getStripe()}>` 만으로 뜬다). 대신 **구글 주소 자동완성은
  꺼진다** — 자체 Google Maps Places 키를 `autocomplete.apiKey` 로 넘겨야 켜지고, 없어도 수동 입력은 정상이다
- 완료 판정은 나라마다 필수 칸이 달라 Stripe 의 `event.complete` 를 그대로 쓴다
- OIDC `address` 클레임에 `locality`(city) · `region`(state) · `country` 를 추가했다(표준 필드명)

## 결제 아키텍처 (PayApp + Stripe 공존)

- **PayApp**: `users/payment.service.ts`. **빌링키는 판매자 계정 귀속** — 카드는 (카드 × 판매자) 조합마다 `billRegist`로 발급·저장하고(`PaymentMethod.sellerId`, `merchantId = seller.sellerId`), 결제 판매자는 `paymentMethod.sellerId`가 결정. A 판매자로 발급한 빌링키를 B로 `billPay`하면 거부됨. 웹훅 `/webhooks/payapp`
- **Stripe (MoR)**: `users/stripe.service.ts`. 플랫폼이 Merchant of Record, **단일 키·Connect 미사용**. 정산 귀속은 `metadata.userId` + `PaymentTransaction.userId`. 빌링은 저장카드 off_session(Subscriptions 미사용). Link 활성화됨(PaymentElement에 자동 표시)
  - Stripe Customer는 사용자당 1개 재사용: `User.stripeCustomerId` (없으면 저장카드 레코드에서 백필 후 저장)
  - 웹훅 `/webhooks/stripe` — **일회성 결제의 PENDING→PAID 전환은 전적으로 웹훅 의존**. Stripe 대시보드에 엔드포인트 등록 필수, 서명 시크릿은 Doppler `API_STRIPE_WEBHOOK_SECRET`. rawBody 필요(`main.ts`에서 `rawBody: true`)
  - 공개 비즈니스 정보(영수증 연락처)·결제수단 활성화(capability)는 **본인 계정 API 수정 불가** — 대시보드에서만 변경
  - **명세서 꼬리표(`statementDescriptorSuffix`)**: MoR라 명세서 앞머리가 언제나 우리 법인
    (계정 프리픽스 `BLUEBAMBOO`)이라 구매자가 «어느 서비스에 낸 돈»인지 못 읽는다 = 차지백의 첫째 원인.
    그래서 서비스가 꼬리표를 넘긴다(`/service/stripe/payment-intent`·`/charge`).
    `normalizeStatementSuffix`가 Stripe 규칙(라틴, `< > \ ' " *` 금지, 전체 22자)으로 다듬고
    **`STATEMENT_SUFFIX_MAX`(=10, 22 − 프리픽스 10 − `* `)로 자른다** — Stripe는 긴 꼬리표를
    **거부하지 않으므로**(2026-09-18 실측) 안 자르면 명세서에서 조용히 잘린다 — 프리픽스를 대시보드에서
    줄이면 이 상수도 함께 올릴 것. 🔴 **카드에만 붙는다**(카카오페이·네이버페이는 기본 명세서)
  - **영수증(`email` → `receipt_email`)**: 주소를 주면 Stripe가 대신 보낸다. `ensureServiceCustomer`는
    **이미 있는 손님도 주소를 주면 갱신**한다 — 만들 때만 넣으면 그 전에 생긴 손님은 영영 못 받는다.
    갱신 실패는 삼킨다(영수증 때문에 결제를 막지 않는다)
  - **분쟁(`charge.dispute.created`/`closed` → `syncDispute`)**: MoR라 카드사와 다투는 당사자가 우리다.
    🔴 **접수에서 상태를 내리지 않는다** — 분쟁은 이길 수 있어서 CANCELLED 로 덮으면 «결제된 적 없는 건»이
    된다. 진 것(`lost`)만 환불과 같은 자리(CANCELLED/PARTIAL_CANCELLED)로 내린다. 사유·판정·대응 기한은
    `rawResponse.dispute` 에 남고 그대로 서비스 콜백에 실린다(`payment.disputed`·`payment.dispute_closed`).
    🔴 **Stripe 엔드포인트에 두 이벤트를 등록해야 배달이 온다** — 코드만 고치면 아무 일도 안 일어난다
  - **결제수단 목록은 대시보드 설정을 따름**(card/link/kr_card/kakao_pay/naver_pay/amazon_pay). 코드에서 `payment_method_types`를 고정하지 않음
  - **리다이렉트형 수단(네이버페이 등)**: `confirmSetup`/`confirmPayment`에 `return_url` **필수**(`redirect: 'if_required'`여도 필수). 복귀 전용 라우트 `apps/web/src/app/stripe/return/page.tsx` — `setup_intent`면 카드저장 확정 API 호출, `payment_intent`면 결과 안내(거래 상태 반영은 웹훅). `next`는 내부 경로만 허용(오픈 리다이렉트 차단). 카드는 이탈이 없어 이 라우트를 거치지 않음
  - **네이버페이는 카드번호·브랜드를 주지 않음**. 확보 가능한 건 `type`/`buyer_id`(동일 계정 식별 해시)/`funding`(card|points) + SetupIntent의 `mandate`뿐 → `payment_methods.pmType`(varchar) + `pmDetail`(jsonb)에 저장. 카드는 `pmDetail`에 brand/last4/funding/country/exp*. 프론트는 `pmType !== 'card'`일 때 `cardNo`(`****`) 대신 funding·buyerId를 표기

### Stripe 공개키 배포 — `GET /stripe/config` (인증 불필요)

플랫폼이 MoR 라 Stripe 계정이 하나뿐이다. 연동 서비스가 publishable 키를 **자기 환경변수로
복사해 두면 test→live 전환 때 그쪽만 옛 키로 남아 조용히 깨진다.** 그래서 키의 출처를
API 한 곳에 두고 내려 준다(`users/stripe-config.controller.ts`).

- 값은 **기존 `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` 를 그대로 읽는다.** 단일 이미지가 doppler run 으로
  api·web 을 함께 띄우므로 api 프로세스도 같은 env 를 받는다 — 같은 값을 `API_` 이름으로 또 만들면
  이 엔드포인트가 없애려는 복사본 표류를 플랫폼 안에서 되풀이하게 된다
  (web 을 따로 배포하게 되면 그때 `API_STRIPE_PUBLISHABLE_KEY` 가 우선한다)

- 응답 `{ publishableKey, livemode }`. `livemode` 는 `pk_live_` 접두사로 판정
- 인증을 걸지 않는다 — publishable 키는 공개가 설계 의도이고 이미 web 번들에 들어 있다
- 키가 없으면 200 + 빈 문자열이 아니라 **503** 이다(연동 쪽에서 «결제칸이 안 뜬다»로만 보이면 못 고친다)

### 중앙집중 수납 모델 (핵심 설계)

다른 서비스들의 결제를 이 플랫폼이 **중앙집중으로 수납**한다:

- 각 서비스 = 플랫폼 사용자(API 키 소유자). 서비스가 자기 API 키로 결제 API를 호출하면 거래가 그 서비스의 userId로 귀속 → **서비스별 정산 집계가 자동**
- 일회성 결제 흐름: 서비스 백엔드 `POST /profile/stripe/payment-intent`(API 키) → `clientSecret`·`orderId`·`transactionId` 수령 → 서비스 프론트가 플랫폼 publishable key로 confirm → 플랫폼 웹훅이 PAID 동기화 → 서비스는 `GET /profile/payments/transactions?externalOrderId=...`로 조회
- **`externalOrderId`**: 서비스측 주문번호. payment-intent 생성 시 받아 Stripe metadata + `payment_transactions.externalOrderId`(인덱스)에 저장 — 서비스측 대사(reconciliation)용
- **금지 패턴**: `/profile/stripe/*`(= 키 소유자 본인 경로)로 **최종 사용자의 카드 저장·빌링** 대행. 모든 최종 사용자 카드가 키 소유자 1명의 Customer에 섞여 카드-사용자 매핑 오류 시 플랫폼이 오청구를 막을 수 없음. **최종 사용자 빌링은 `/service/stripe/*`(아래)로 간다** — `externalUserId` 단위 Customer 분리가 거기서 끝났다
- 결제 완료 통지는 **플랫폼→서비스 콜백 웹훅**(아래)이다. 거래 조회(`GET /profile/payments/transactions`)는 대사용으로 남는다

### 연동 서비스의 최종 사용자 — `/service/stripe/*` (`users/service-stripe.controller.ts`)

플랫폼 계정이 **없는** 손님의 Stripe 결제·정기결제. 후원 페이지처럼 «그 서비스에만 로그인한
사람»이 카드를 다는 자리다.

- **왜 `/profile/stripe/*` 로는 안 되나**: 거기는 카드를 `payment_methods.userId` = 부른 사람으로
  단다. 서비스 API 키로 부르면 **손님 카드가 전부 키 소유자 한 명의 Customer 에 붙는다** —
  위 «금지 패턴»이다. 여기서는 `service_customers(serviceUserId, externalUserId)` 마다 Stripe
  Customer 를 따로 세우고, 카드는 `payment_methods.serviceCustomerId` 로 갈린다
  (그래서 `payment_methods.userId` 가 **nullable 이 됐다** — 둘 중 하나만 찬다)
- **`externalUserId`** 는 서비스가 부르는 자기 사용자 id 다. 플랫폼은 뜻을 모르고 그대로 되돌려
  준다 — 같은 문자열이라도 **서비스가 다르면 남남**이다(유니크가 두 칸 묶음인 이유)
- **자격은 서비스 API 키 하나뿐**이다. `/sso/payments` 와 달리 사용자 토큰이라는 것이 아예 없다
  (손님에게 플랫폼 계정이 없다). 서비스가 자기 손님을 인증했다고 **믿는 대신**, 카드가
  `serviceCustomerId` 로 갈려 있어 남의 서비스 손님에게는 닿지 않는다
- 정산 귀속은 그대로 **서비스**다 — `payment_transactions.userId` = 키 소유자. 새 칸
  `serviceCustomerId`·`externalUserId`(인덱스)가 «그 서비스의 누구»를 가리킨다. 두 축을 헷갈리지 말 것
- 흐름: `POST setup-intent` → 프론트 `confirmSetup` → `POST payment-methods`(확정) →
  매달 `POST charge`. 일회성은 `POST payment-intent` 하나이고 **`externalUserId` 를 안 주면
  Customer 없이** 만든다(익명 결제 — 서비스 소유자 Customer 에 남의 결제를 달지 않는다).
  `savePaymentMethod` 는 `externalUserId` 없이는 **거부**한다(카드의 임자가 없다)
- 🔴 `billingKey`(pm_xxx)는 목록 응답에서 뺀다(`/sso/payments` 와 같은 규칙). 카드 해지는
  Stripe `detach` 까지 한다 — 안 떼면 고객의 Link 화면에 계속 남는다

### 플랫폼 → 서비스 콜백 웹훅 (`users/service-webhook.service.ts`)

결제 결과를 서비스에 되돌려 준다. 구독 단위는 **서비스(=API 키 소유자)** 이고 표는
`service_webhooks` 다 — `api_keys` 에 매달면 키를 갈아끼울 때마다 웹훅이 조용히 끊긴다.

- 등록·조회·삭제: `GET/POST/DELETE /service/stripe/webhooks`. **시크릿은 만든 직후 한 번만**
  평문으로 나간다(목록에는 없다). `url` 은 **https 강제** — 서명이 있어도 금액·후원자가 평문으로 흐른다
- 이벤트 셋: `payment.paid` · `payment.failed` · `payment.refunded`. `events` 가 **빈 배열이면 전부** 받는다
- 서명은 Stripe 와 같은 모양 `X-PDS-Signature: t=<초>,v1=<hex>` 이고 서명 대상은 **`${t}.${body}`** 다
  (타임스탬프를 빼면 지난 요청을 그대로 되쏠 수 있다). 받는 쪽 기준 구현은
  `ServiceWebhookService.verify()` — 허용 오차 300초
- 🔴 **배달은 던지지도 기다리지도 않는다.** 부르는 자리가 Stripe 웹훅 처리 한가운데라, 여기서
  예외가 나면 플랫폼이 Stripe 에 5xx 를 돌려주고 **Stripe 가 같은 이벤트를 다시 쏜다** —
  남의 서버가 죽은 것 때문에 우리 동기화가 되풀이된다. 재시도는 0s·5s·30s 세 번이고
  마지막 결과만 `service_webhooks.lastStatus/lastError` 에 남는다
- 🔴 **`dispatchOnce`**: 같은 거래가 두 길로 확정된다 — off_session 청구는 응답에서 곧장 PAID 가
  되고 잠시 뒤 Stripe 웹훅이 같은 결과를 또 들고 온다. `rawResponse.dispatched` 표식이 없으면
  서비스가 같은 결제를 **두 번 적는다**. 반대로 정기결제 청구에서 `chargeServiceCard` 가 직접
  쏘지 않으면 **아예 못 받는다** — 웹훅이 와도 이미 PAID 라 `syncPaymentIntent` 의 전이 조건에 안 걸린다

### 연동 서비스 정기결제 — `/sso/payments/*` (`users/sso-payment.controller.ts`)

최종 사용자의 **빌링키**를 서비스의 판매자 계정으로 발급한다. 학생 구독처럼 «매달 자동으로
빠져나가는» 요금이 이 길을 쓴다.

- **왜 `/profile/payments` 로는 안 되나**: 거기는 «내 카드를 **내가 소유한** 판매자 계정에» 등록하는
  곳이다(`registerCard` 의 `seller.userId === user.id` 검사). 연동 서비스의 고객은 우리 판매자 계정을
  소유하지 않아 그 문으로는 못 들어온다. 여기서는 판매자를 **`oauth_clients.payappSellerId`** 로 정한다
  (관리 콘솔에서 서비스마다 걸어 준다. 비어 있으면 그 서비스는 정기결제를 못 쓴다)
- 발급 본체는 `payment.service.ts` 의 `registerCardOnSeller` / `chargeCardOnSeller` 다.
  판매자를 **고르는 규칙만** 둘로 갈렸을 뿐이라 본체는 한 벌로 둔다 — 소유권 검사는 부르는 쪽 몫

**자격이 셋이다. 부르는 시점이 다르기 때문이다.**

| | 자격 | 왜 |
|---|---|---|
| 카드 등록 `POST /sso/payments/methods` | **플랫폼 세션** | 카드번호를 받는 화면이 플랫폼에 있다(아래) |
| 조회·해지 `GET`/`DELETE .../methods` | **SSO 액세스 토큰 + `payment` scope** | 사용자가 그 서비스 화면을 보고 있다 |
| 청구 `POST /sso/payments/charge` | **서비스 API 키** | 매달 도는 일이라 사용자 토큰이 없다(15분짜리다) |

🔴 **카드번호는 플랫폼만 받는다.** PayApp `billRegist` 는 결제창이 아니라 카드번호를 그대로 받는
API 라, 연동 서비스가 자기 폼으로 받으면 그 서비스의 서버·로그가 카드정보 취급 범위(PCI)에 들어간다.
그래서 등록 화면을 플랫폼이 갖는다 — `apps/web/src/app/payments/register`
(`?client_id=&return_url=`). 서비스는 사용자를 그리로 보내고 복귀만 받는다.
**복귀 주소는 그 클라이언트의 `redirectUris` 와 출처가 같아야 한다**(`register-context` 가 검증).
검사 없이 되돌려 보내면 카드 등록 직후라는 가장 속기 쉬운 순간에 오픈 리다이렉트가 된다.

🔴 **청구가 «서비스 키로 최종 사용자 카드 대행» 금지에 걸리지 않는 이유**: 카드는 사용자 본인이
자기 세션으로 등록했고 `payment_methods.userId` 로 갈려 있다. 금지가 막는 것은 «키 소유자 한 명의
Customer 에 남의 카드가 섞이는 것»이다. 그래도 남의 서비스가 우리 고객을 긁지 못하게,
**키 소유자 = 그 클라이언트의 판매자 계정 주인**일 때만 통과시킨다.

🔴 **SSO 토큰으로 열린 문은 여기가 처음이다.** `SsoScopeGuard`(`common/guards/sso-scope.guard.ts`)가
`isSsoToken` 을 쓰는 유일한 곳이다 — 그전까지 그 헬퍼는 정의만 되어 있었다.
`ApiKeyOrSessionGuard` 는 여전히 SSO 토큰을 거부한다(scope 동의 우회 차단). 두 가드를 헷갈리지 말 것.

⚠️ **남은 구멍 — `allowedScopes` 가 검증되지 않는다.** `/auth/authorize` 는 요청받은 scope 를 그대로
토큰에 싣는다(`oauth_clients.allowedScopes` 는 저장·노출만 된다). 그래서 `payment` scope 는
지금 **클라이언트가 스스로 붙일 수 있다.** 클라이언트가 confidential(시크릿 보관)이고 우리가 직접
등록하는 것들뿐이라 당장의 구멍은 아니지만, 이 문을 진짜로 잠그려면 authorize 에서
allowedScopes 를 검사해야 한다. 🔴 지금 켜면 **allowedScopes 가 기본값(openid,profile)인 기존
클라이언트의 로그인이 깨진다** — DB 를 먼저 채우고 켤 것.

## 약관·방침 허브와 마케팅 수신 동의 — `legal` 모듈 (2026-12-22)

여러 서비스에 흩어져 있던 이용약관·개인정보처리방침의 **원본을 플랫폼 한 곳**에 둔다.
서비스는 본문을 복사해 두지 않고 여기서 받아 그리고, 마케팅 수신 동의 기록도 플랫폼이 갖는다.
약관·방침 동의도 기록한다(2026-12-25 사용자 결정, 12-23 의 «기록하지 않는다»를 뒤집음 — 아래 «약관 동의 기록»).

- **원본**: `apps/api/legal/index.json`(서비스·문서 목록) + `legal/<서비스>/<문서>/<시행일>.md`.
  **파일 이름이 판 번호다.** 서비스 id 는 `platform` 을 빼면 **OAuth `clientId` 와 같다**(`bbforest-shop`·`hapbbi`·`park050`).
  `<시행일>.<언어>.md` 는 번역본(참고용, 판은 한국어 원본 기준). 제목과 시행일은 화면이 그리므로 본문에 넣지 않는다
  - **개정은 새 시행일 파일로 추가한다.** 지난 판 파일은 보존하지 않아도 된다(2026-12-23 사용자 결정 — 통합 때 이전 판을 지웠다. 이력은 git 에 있다). 다만 문서마다 파일이 하나는 있어야 한다.
    시행일이 미래면 예고판으로 함께 공개되고 그날(KST)부터 현행이 된다 — 사전 공지가 이것으로 끝난다
  - 🔴 운영 이미지는 `Dockerfile` 이 `/app/legal` 로 복사한다(`process.cwd()/legal`, `public` 과 같은 규칙).
    문서가 목록에 있는데 본문이 없으면 **부팅에서 멈춘다**
  - 수집 항목·위탁 업체가 바뀌면 그 서비스 저장소가 아니라 **여기 문서를 고친다**
  - **공통 값은 `legal/common.json` 한 곳에 둔다** — 회사명·대표·주소·보호책임자(성명·메일)·구제기관 목록.
    본문에는 `{{company.name}}` · `{{company.ceo}}` · `{{company.address}}` · `{{privacyOfficer.name}}` ·
    `{{privacyOfficer.email}}` · `{{remedyAgencies}}` 로 적고 응답 때 채운다(`fillCommon`). 새 문서도 값을 직접 적지 않는다.
    값이 바뀌면 `history` 에 **새 `since` 항목을 추가**한다(기존 항목을 고치지 않는다) — 현행판·예고판은 오늘 값,
    지난 판은 그 판이 현행이던 마지막 날의 값으로 나온다. 모든 항목이 같은 키를 다 가져야 하고, 본문이 없는 키를
    가리키면 부팅에서 멈춘다. 번역본(en·ja)과 서비스 고유 값(햅삐 `hello@hapbbi.com`)은 본문에 그대로 둔다
- **조회(공개)**: `GET /legal/documents`, `GET /legal/documents/:service/:document?version=&locale=`(마크다운).
  웹은 `/legal`(허브) · `/legal/<서비스>/<문서>` · 기존 `/terms`·`/privacy`(주소 유지, 같은 본문).
  웹 서버 컴포넌트가 `API_PROXY_TARGET` 으로 받으므로 **`force-dynamic`** 이다(이미지 빌드 때는 API 가 없다)
- **문서 합치기(`mergedInto`)**: `index.json` 문서에 `"mergedInto": { "service", "document", "since" }` 를 적으면
  `since`(KST)부터 그 문서의 현행판은 대상 문서다 — 주소(`/legal/<서비스>/<문서>`, 서비스들이 쓰는 조회 API)는 그대로 두고
  본문만 대상 것이 나간다. `?version=` 을 주면 합쳐지기 전의 지난 판이 계속 열린다. 목록 응답의 `mergedInto`/`merged` 로
  화면이 «○월 ○일부터 통합 방침 적용»을 그린다. 대상이 없거나 대상도 합쳐지는 문서면(연쇄) 부팅에서 멈춘다.
  서비스별 개인정보처리방침 4개(자사몰·햅삐·주차050·에케봇)가 2026-12-23 부터 `platform/privacy` 통합본으로 합쳐졌다(예고 기간 없이 바로 시행 — 사용자 결정).
  통합본은 서비스를 나열하지 않는다(서비스가 늘어도 그대로 적용되게) — 새 처리 항목·위탁이 생기면 통합본의 새 판에 적는다
- **수신 동의 관문**: `GET /auth/authorize` 가 코드를 내주기 전에 `marketingPromptFor(userId, clientId)` 를 본다.
  수신 동의를 받는 서비스(`marketing.label`)인데 아직 답한 적이 없으면 웹 `/consent` 로 보내고, 화면이
  `POST /legal/marketing`(`method: sso_connect`)으로 답을 적은 뒤 authorize 로 되돌아온다. **한 번 답하면(거절 포함) 다시 뜨지 않는다.**
  화면은 «모두 동의 (선택 항목 포함)» + 같은 모양의 체크 줄 셋(필수 이용약관·필수 개인정보처리방침·선택 수신 동의, 모두 기본 해제) + «계속»이다. 필수 둘은 체크해야 넘어가고 `legal_consents` 에 적는다. `autoGrant` 와 무관하다(그건 정보 제공 범위 동의다)
  - 수신 동의를 받지 않는 서비스(햅삐플랜 — 자체 가입 화면에서 받는다, 에케봇)와 `index.json` 에 없는 서비스는 관문 없이 지나간다
  - ⚠️ 앱-앱 로그인(`POST /sso/social-login`)은 화면을 띄울 자리가 없어 **관문을 타지 않는다**
- **약관 동의 기록** `legal_consents`(2026-12-25): 누가·어느 문서·몇 판(시행일)·언제·어느 화면(`method`)·IP·브라우저. `POST /legal/consents`(세션 쿠키로만, `{ documents: [{ service, document }], method }`)
  - 🔴 **화면에 실제로 보여 준 문서를, 사용자가 누른 때에만 적는다.** 웹은 `src/hooks/useLegalNotice.ts` 하나를 거친다: `login`(로그인 화면의 «동의하는 것으로 간주» 안내를 보고 로그인) · `signup`(가입 완료) · `sso_connect`(`/consent` 에서 직접 체크). 이미 로그인돼 안내 없이 지나간 방문은 적지 않는다
  - 판은 서버가 현행판으로 정하고 합쳐진 문서는 대상 문서로 적는다. 같은 판은 처음 기록만 남고, 개정되면 다음에 누를 때 한 줄이 더 생긴다. 기록이 없다고 로그인을 세우거나 다시 묻지 않는다
  - 로그인 화면은 그 서비스의 전용 약관(`kind: agree`, 지금은 햅삐플랜)도 함께 보여 주고 적는다. `login` 기록은 실패해도 로그인을 막지 않는다
  - ⚠️ 화면을 거치지 않는 앱 로그인(`/sso/social-login`·`/sso/phone-login`)은 적히지 않는다 — 그 서비스가 자기 화면에서 받고 적는다(햅삐플랜은 `web_user` 에 동의 일시)
- **마케팅 수신 동의(선택)** `marketing_consents`: 서비스별, **덮어쓰지 않고 쌓는 이력**(최근 줄이 현재 상태).
  `index.json` 의 `marketing.label` 이 있는 서비스만 받는다(기본 해제 — 미리 체크하면 유효한 동의로 인정받지 못할 수 있다. 설명 문단 없음 — 발송 수단까지 이 한 줄에 적는다). 세션 쿠키로만 적는다(SSO 토큰·API 키 불가).
  철회는 웹 `/profile/consents`(`POST /legal/marketing`). 서비스는 `GET /auth/userinfo` 의 `marketingAgreed`(true/false/null) 또는
  서버 인증으로 `GET /sso/marketing-consents`(동의한 ACTIVE 회원 전부) · `GET /sso/members/:id/marketing-consent` 를 읽는다.
  🔴 광고성 메시지는 **보내기 직전에** 여기서 확인한다 — 복사해 둔 값은 철회 뒤에도 남는다.
  ⚠️ 2년 주기 수신 동의 재확인 안내는 아직 없다
- `AuthModule` ↔ `LegalModule` 은 서로 가져가므로 **양쪽 다 `forwardRef`** 다(관문 ↔ 세션용 `JwtModule`)
- 검증: `node scripts/verify-legal.mjs`(실제 문서 + 메모리 DB — 조회·번역본·공통 값·문서 합치기·관문·마케팅 이력)

## 알림톡 발송 (중복 폭주 방지)

`alimtalk/alimtalk.service.ts`의 `send()`는 두 겹의 안전장치를 갖는다. 2026-08-20 장애(1분에 207건, 한 수신자 16통) 재발 방지용:

- **중복 차단**: 알리고를 호출하기 **전에** Redis `SET NX`로 선점한다. 키 = sha256(채널·템플릿코드·수신번호·치환 끝난 본문/타이틀/서브타이틀/버튼·예약시각), TTL = `API_ALIMTALK_DEDUP_TTL_SEC`(기본 60초, `0`이면 비활성). 선점 실패 시 **발송하지 않고 200 + `data.duplicated: true`**로 직전 결과를 그대로 돌려준다 — 4xx/5xx를 주면 호출측 재시도 루프가 계속 돌기 때문. 알리고 호출 자체가 실패하면 선점을 풀어 정당한 재시도를 허용한다
- **전송 성공 후 저장 실패는 500이 아니다**: 알리고 200을 받은 뒤의 DB 저장·감사로그 실패는 `logger.error`만 남기고 발송 성공 응답을 반환한다(`messageId: null`). 여기서 500을 던지면 이미 나간 메시지를 호출측이 재발송한다 — 실제 장애가 이 경로였다(엔티티에만 있던 `tplExtra`/`tplAdvert` 컬럼 누락 → INSERT 42703 → 500 → 재시도 폭주)
- `RedisService.setIfAbsent(key, value, ttl)`가 선점 프리미티브. Redis 장애 시 인메모리 폴백(단일 인스턴스 한정)

## 메일 발송 — `mail` 모듈 (2026-12-19)

연동 서비스(hello·paran-mkt 등)는 발송처를 직접 부르지 않고 **플랫폼을 거쳐** 메일을 보낸다.
발송처(지금은 Resend)와 그 키는 플랫폼만 안다 — 발송처를 바꿀 때 서비스들은 손대지 않는다.

- **발송처 경계**: `mail/providers/mail-provider.ts` 의 `MailProvider` 인터페이스(`send`·`fetch`·`parseWebhook`).
  구현체는 `resend.provider.ts` 하나이고, 고르는 곳은 `mail/mail-provider.module.ts` 의 `useClass` 한 줄이다.
  🔴 발송처 고유 형식(필드명·이벤트 이름·서명 헤더·발송처 id)을 이 경계 밖으로 내보내지 않는다.
  서비스에 나가는 것은 플랫폼 메일 id(`mail_messages.id`)와 플랫폼 상태(`MailStatus`)뿐이다
- **엔드포인트**(`mail.controller.ts`, API 키 + `mail` 권한):
  `POST /mail/send` · `GET /mail/messages/:id` · `GET/POST/DELETE /mail/webhooks`.
  🔴 가드는 `ApiKeyGuard` 다(서버끼리 부르는 창구라 세션을 받지 않는다). 소유자(`userId`) 없는 키도 거부한다
- **응답 코드가 «나갔는가»의 판정이다**: 201 접수 / 400·422 안 나감 / 502·503 모름.
  서비스는 502·503 이면 같은 `idempotencyKey`(본문 또는 `Idempotency-Key` 헤더)로 다시 부른다.
  키는 `mail_messages(ownerUserId, idempotencyKey)` 유니크로 막고, 발송처에는 `<소유자>/<키>` 로 넘긴다
  (서비스끼리 키가 겹쳐도 남남). 접수된 키로 다시 오면 보내지 않고 처음 결과 + `duplicated: true`
- 🔴 **발송처 접수 뒤의 저장 실패는 5xx 가 아니다**(알림톡 2026-08-20 장애와 같은 이유) — 로그만 남기고 성공을 돌려준다
- **본문 보관**: 제목·본문을 `mail_messages` 에 남긴다(발송처가 조회를 안 줘도 «보낸 그대로»를 돌려주기 위해).
  첨부는 이름·크기만. `storeContent: false` 면 본문을 안 남긴다. 로그인 인증코드는 `MailService` 를 거치지 않고
  발송처로 바로 보내 아예 기록하지 않는다. ⚠️ 보관 기한·파기는 아직 없다
- **상태 갱신**: 발송처 웹훅 `POST /webhooks/mail`(서명 검증, `API_RESEND_WEBHOOK_SECRET`) → `mail_messages.status` 갱신 →
  보낸 서비스의 콜백으로 `mail.<상태>` 전달(`ServiceWebhookService.dispatchEvent`, 결제 콜백과 같은 `X-PDS-Signature`).
  늦게 온 «접수»는 «도착»을 되돌리지 않는다. 웹훅을 못 받은 건은 `GET` 때 발송처에 물어 채운다(30초에 한 번)
- 🔴 **콜백은 소유자 단위다**: 운영의 API 키는 전부 한 계정 소유라, 한 서비스가 등록한 메일 콜백에 다른 서비스 메일의 이벤트도 간다.
  그래서 이벤트에 보낸 쪽의 `idempotencyKey` 를 싣는다 — 받는 서비스는 자기 키 접두사(paran-mkt 는 `paran-`)로 가린다
- **콜백 필터**: 메일 이벤트는 `events` 에 **적어 둔 것만** 받는다. 결제 콜백의 «빈 배열 = 전부»는 `payment.*` 에만 해당한다 —
  기존 결제 콜백에 모르는 이벤트가 흘러들지 않게 한 것이다
- **통합 전 메일**: 서비스들이 옛 발송처 id 를 기록에 갖고 있다. `GET /mail/messages/:id` 는 우리 표에 없으면
  발송처에서 찾아 같은 모양(`legacy: true`)으로 돌려준다. ⚠️ 이 경로는 소유자 검사를 할 수 없다
  (id 를 아는 `mail` 권한 키면 읽는다). 발송처를 바꾸면 이 경로는 더 못 쓴다
- 🔴 **본문 크기**: 첨부를 JSON(base64)에 싣으므로 `/mail/send` 만 한도를 40MB 로 올린다(`mail/mail-body-parser.ts`).
  `json()` 을 그대로 `app.use` 하면 Nest 가 «이미 JSON 파서가 있다»고 보고 **기본 파서를 안 붙여 다른 모든 경로의
  본문이 비어 온다** — 이름이 다른 함수로 감싼 이유다
- `MailProviderModule` 을 `MailModule` 과 따로 둔 이유: `AuthModule` → `MailModule` → `UserModule` → `AuthModule` 고리를 피한다
- 발송처 교체 절차: ① `MailProvider` 구현체 작성 ② `mail-provider.module.ts` 의 `useClass` 교체 ③ 새 발송처 대시보드에
  `https://platform.bbforest.net/api/webhooks/mail` 등록 ④ `verify-mail.mjs` 의 발송처 가짜 응답을 새 형식으로
- 검증: `node scripts/verify-mail.mjs`(격리 Docker PostgreSQL·실제 마이그레이션·발송처와 서비스 콜백 대체)

## 컨벤션·함정

- 🔴 **요청에서 온 값을 TypeORM 조건·저장에 그대로 넣지 말 것**(2026-12-23 보안 점검에서 둘 다 실제로 뚫렸다)
  - 조회: `findOneBy({ token })` 의 값이 undefined·null 이면 TypeORM 이 그 조건을 **버리고** 아무 행이나 준다.
    `/auth/token` 이 이걸로 남의 계정 토큰을 내줬다. 비밀값은 문자열인지 먼저 확인한다. 클라이언트 인증은
    `verifyClientCredentials`(`auth/service-client-auth.ts`) 하나로 한다
  - 저장: 전역 `ValidationPipe` 가 없어 DTO·`Pick<>` 타입은 실행 중에 아무것도 거르지 않는다. `update(id, body)`·
    `Object.assign(entity, body)` 대신 허용한 칸만 골라 옮긴다(`roles`·`userId` 로 관리자 승격이 됐다)
- 🔴 **웹에서 주소창으로 받은 이동 목적지(`redirect`·`next`)는 `apps/web/lib/auth-redirect.ts` 의 `safeInternalPath` 를 거친다.**
  그대로 `router.replace`·`location.href` 에 넘기면 `javascript:` 가 플랫폼 출처에서 실행된다(2026-12-23 로그인 화면에서 재현). 검증은 `verify-oidc.mjs`
- 🔴 **회원이 적은 주소로 요청할 때는 `publicFetch`(`common/utils/public-fetch.util.ts`)만 쓴다**(2026-12-23). 이름을 푼 결과까지 보고 사설망·루프백·테일넷·메타데이터 주소로는 연결하지 않는다(리다이렉트로 옮겨 간 곳도 같다). 지금 쓰는 곳은 콜백 웹훅 배달과 `GET /time/:url`. 등록할 때는 `isInternalHost` 로 미리 거절한다. 검증: `node scripts/verify-public-fetch.mjs`
- `API_JWT_SECRET` 은 32자 이상이어야 하고 없거나 짧으면 **부팅에서 멈춘다**(`common/utils/jwt-secret.util.ts`). 기본값을 다시 넣지 않는다
- **패키지 재정의(루트 `package.json` 의 `overrides`)**: next 안쪽 `postcss`, `glob`, `picomatch`, `test-exclude` 는 상위 패키지가 옛 버전에 묶여 있어 고쳐진 버전으로 바꿔 끼운 것이다. 상위 패키지가 따라오면 지운다. HTML 파싱은 `common/utils/html.util.ts` 의 `loadHtml` 을 쓴다 — `cheerio` 는 고쳐진 버전이 없어 뺐다. ⚠️ npm 은 기존 잠금 파일에 `overrides` 변경을 제대로 반영하지 못하고, `node_modules` 를 두고 다시 풀면 arm64 바이너리가 잠금 파일에서 빠져 운영 빌드가 깨진다. 바꾼 뒤에는 `npm ci` → `npm ls --all`(missing 없음) → `npm audit` 과 `oxide-linux-arm64`·`swc-linux-arm64` 항목이 남아 있는지까지 본다
- **Swagger CLI 플러그인 금지**: api가 ESM이라 플러그인이 require 주입으로 부팅을 깨뜨림. DTO + `@ApiProperty`로 직접 명세할 것
- 🔴 **엔티티끼리 서로 import 하면 `Relation<>`을 쓸 것** (ESM + `emitDecoratorMetadata` 함정).
  양방향 관계(`@OneToMany` ↔ `@ManyToOne`)는 두 파일이 서로를 import 하는데, `paymentMethod: PaymentMethod`
  같은 **단수 속성**은 `__metadata("design:type", PaymentMethod)`로 컴파일돼 클래스를 **즉시** 참조한다.
  나중에 평가되는 쪽이 TDZ에 걸려 `ReferenceError: Cannot access 'X' before initialization`으로
  **부팅이 통째로 죽는다**(2026-09-17 `payment_method_usages` 배포가 이걸로 실패했다. 증상이
  «헬스체크 unhealthy → 롤백»이라 원인이 안 보이고, 컨테이너 로그를 봐야 한 줄이 나온다).
  - 고치는 법: `import type { Relation } from 'typeorm'` + `paymentMethod: Relation<PaymentMethod>`.
    design:type이 `Object`로 떨어져 고리가 끊긴다
  - **배열 쪽(`usages: PaymentMethodUsage[]`)은 안전하다** — design:type이 `Array`다.
    `() => PaymentMethod` 화살표도 지연 호출이라 안전하다. 터지는 건 **단수 속성 한 줄**뿐이다
  - **타입체크로는 안 잡힌다**(`tsc --noEmit` 통과한다). 빌드 전에 확인하려면 컴파일 후
    그 모듈을 실제로 import 해 볼 것
- 🔴 **PayApp 웹훅은 위조를 거른 뒤에만 반영한다**(`assertGenuinePayappNotice`): 판매자 userid·linkkey·linkval, 주문번호, 거래번호, 금액이 우리 기록과 맞아야 하고 아니면 403. 저장 실패는 삼키지 않고 던진다(SUCCESS 를 안 주면 PayApp 이 다시 보낸다). linkkey·linkval 은 저장·로그에 남기지 않는다. 검증: `node scripts/verify-payment-metadata.mjs`
- 🔴 **엔티티를 새로 만들면 세 곳에 등록할 것** — `TypeOrmModule.forFeature([...])`(모듈),
  **`app.module.ts` 의 `entities: [...]`**, **`data-source.ts` 의 `entities: [...]`**.
  뒤 둘은 **글롭이 아니라 명시적 배열**이라 빠뜨리기 쉽고, 빠뜨리면 `tsc` 도 `forFeature` 도
  통과한 채 **부팅에서** `TypeORMError: Entity metadata for X#y was not found` 로 죽는다
  (2026-09-17 배포 실패. `app.module.ts` 만 고치고 `data-source.ts` 를 빠뜨리면 앱은 뜨는데
  `npm run typeorm` 계열 CLI 만 깨져 더 늦게 발견된다)
- 마이그레이션은 raw SQL `queryRunner.query()` 스타일, 파일명 `<timestamp>-<Name>.ts`, 클래스 `name` 필드 필수
- **배포 전에 «부팅 단계»를 따로 확인할 것.** 위 두 함정(순환 import·엔티티 미등록)은 모두
  `tsc --noEmit` 을 통과하고 **컨테이너를 띄워야만** 드러난다. 시크릿 없이 확인하는 법:
  prd 스키마를 `pg_dump --schema-only` 로 뜬 임시 DB에 `migrations` 행까지 복사한 뒤,
  컴파일된 엔티티로 `app.module` 과 같은 목록의 `DataSource` 를 `migrationsRun: true` 로
  initialize 해 본다. 엔티티 메타데이터 빌드·마이그레이션·관계 질의가 한 번에 걸린다
- `amount`는 최소 화폐단위 정수(KRW는 원 단위 그대로), `currency`는 ISO 4217 소문자
- CORS 전 오리진 허용 + credentials — 외부 서비스 프론트 직접 호출 가능하나 장기적으로 화이트리스트 전환 검토
- **Stripe 카드저장은 웹훅이 프론트 콜백을 선점한다**: `setup_intent.succeeded` 웹훅(운영 배포본이 수신)이 프론트의 저장 확정 API보다 먼저 도착해 행을 만드는 경우가 많음(실측 3초). 따라서 **저장 로직을 프론트/dev에서만 고쳐도 반영되지 않고 운영 배포가 선행돼야 함**. `persistSavedCard`는 기존 행 발견 시 `pmDetail`이 비었으면 Stripe 조회로 자가 보정(`backfillPmDetail`)
- **PayApp `billPay` errno 20020 진단법**: generic한 "요청내용 오류"는 대부분 파라미터 문제가 아니라 **판매자 계정이 결제불가 상태**(정산정보/심사 미완료)인 것. reseller userid로 같은 요청을 쏴서 `70170`("결제가 가능한 상태가 아닙니다")이 뜨면 확정 — 코드 의심 말고 PayApp 관리자에서 해당 판매자 심사 상태 확인. (참고: userid 오류=70060, encBill 누락=70020, sub-account 카드등록(billRegist)은 심사 전에도 됨)

## 인프라 상태 (운영)

- **DB**: 신규 Coolify standalone PostGIS 컨테이너 `zemssj25k2tfzzveg81wm4mx`(coolify 네트워크). 구 공유 DB(`gaon-api` 서비스 내 `db`)에서 pg_dumpall로 전체 클러스터 이관(2026-06). Doppler prd `API_DB_HOST`가 zemssj를 가리키므로 재시작·재배포 모두 신규 DB 유지(실측 확인). 구 DB는 롤백용 보존, 다른 앱들(karaoke/hapbbi 등)은 아직 구 DB 사용
- **로컬 dev compose 함정**: dev는 `API_DB_HOST=10.0.9.1`(도커 호스트 게이트웨이 경유로 zemssj:5432 접속). compose down/up 시 네트워크 subnet이 바뀌면 끊기므로 `docker-compose.yml`에 `subnet: 10.0.9.0/24, gateway: 10.0.9.1` **고정**해 둠 — 제거 금지
- **Redis**: hapbbi prd와 공유하는 `r117jk9oigzlhghdo2g5l91u`로 전환 (username/password/db + `keyPrefix: 'api:'`, Doppler prd 설정 완료). 코드 변경 포함이라 재빌드+재배포로 반영되는 구조
