import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApiKey } from '../../admin/entities/api-key.entity.js';
import { ApiServiceGrant } from '../../admin/entities/api-service-grant.entity.js';
import { SERVICE_KEY } from '../decorators/service.decorator.js';
import { hasServiceGrant } from '../utils/service-grant.util.js';

@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    @InjectRepository(ApiKey)
    private apiKeyRepository: Repository<ApiKey>,
    @InjectRepository(ApiServiceGrant)
    private grantRepository: Repository<ApiServiceGrant>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers['authorization'];

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'API 키가 없거나 형식이 올바르지 않아요.',
      );
    }

    const key = authHeader.split(' ')[1];
    const apiKey = key
      ? await this.apiKeyRepository.findOne({ where: { key, isActive: true } })
      : null;

    if (!apiKey) {
      throw new UnauthorizedException('유효하지 않거나 비활성화된 API 키예요.');
    }

    const requiredService = this.reflector.getAllAndOverride<string>(
      SERVICE_KEY,
      [context.getHandler(), context.getClass()],
    );

    // @Service 를 빠뜨린 곳은 열지 않는다(기본 닫힘).
    if (!requiredService) {
      throw new ForbiddenException('API 키로 사용할 수 없는 기능이에요.');
    }

    // 키에 켠 서비스이면서, 키 소유자에게 열려 있는 서비스여야 한다.
    if (
      !apiKey.allowedServices?.includes(requiredService) ||
      !(await hasServiceGrant(this.grantRepository, apiKey.userId, requiredService))
    ) {
      throw new ForbiddenException(
        `해당 서비스('${requiredService}')에 대한 접근 권한이 없는 API 키예요.`,
      );
    }

    request.apiKey = apiKey;
    return true;
  }
}
