import { Controller, Get, Header } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { IdTokenKeyService, oidcIssuer } from './id-token-key.service.js';

/**
 * 기성 OIDC 클라이언트(Cloudflare Access 등)가 읽는 공개 문서 두 개.
 * 인증 없이 열려 있고 공개키와 주소만 담는다.
 */
@ApiExcludeController()
@Controller()
export class OidcDiscoveryController {
  constructor(private readonly idTokenKeys: IdTokenKeyService) {}

  /** id_token 서명 검증용 공개키(JWKS). 개인키가 설정되지 않았으면 빈 목록이다. */
  @Get('auth/jwks')
  @Header('Cache-Control', 'public, max-age=300')
  jwks() {
    return this.idTokenKeys.jwks();
  }

  @Get('.well-known/openid-configuration')
  @Header('Cache-Control', 'public, max-age=300')
  configuration() {
    const issuer = oidcIssuer();
    return {
      issuer,
      authorization_endpoint: `${issuer}/auth/authorize`,
      token_endpoint: `${issuer}/auth/token`,
      userinfo_endpoint: `${issuer}/auth/userinfo`,
      jwks_uri: `${issuer}/auth/jwks`,
      end_session_endpoint: `${issuer}/auth/logout`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: [this.idTokenKeys.algorithm],
      scopes_supported: ['openid', 'profile', 'email', 'phone', 'address'],
      token_endpoint_auth_methods_supported: [
        'client_secret_post',
        'client_secret_basic',
      ],
      claims_supported: [
        'iss',
        'sub',
        'aud',
        'exp',
        'iat',
        'nonce',
        'name',
        'nickname',
        'picture',
        'birthdate',
        'email',
        'phone_number',
        'address',
      ],
    };
  }
}
