import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { Roles } from '../common/decorators/roles.decorator.js';
import { RolesGuard } from '../common/guards/roles.guard.js';
import { isServiceValue } from '../common/service-registry.js';
import { User, UserRole } from '../users/entities/user.entity.js';
import { ApiServiceGrant } from './entities/api-service-grant.entity.js';

/** 회원별 API 이용 권한 관리(관리 콘솔 전용). API 키로는 열지 않는다. */
@ApiExcludeController()
@Controller('auth/api-grants')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class ApiGrantsController {
  constructor(
    @InjectRepository(ApiServiceGrant)
    private readonly grants: Repository<ApiServiceGrant>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  /** 권한이 하나라도 있는 회원 목록 */
  @Get()
  async list() {
    const rows = await this.grants.find({
      relations: ['user'],
      order: { createdAt: 'ASC' },
    });
    const members = new Map<
      string,
      { userId: string; name: string | null; email: string | null; services: string[] }
    >();
    for (const row of rows) {
      const member = members.get(row.userId) ?? {
        userId: row.userId,
        name: row.user?.name ?? null,
        email: row.user?.email ?? null,
        services: [],
      };
      member.services.push(row.service);
      members.set(row.userId, member);
    }
    return [...members.values()];
  }

  /** 회원 한 명의 권한을 보낸 목록으로 맞춘다. 빈 목록이면 전부 거둔다. */
  @Put()
  async replace(
    @Req() req: any,
    @Body() body: { userId?: string; email?: string; services?: string[] },
  ) {
    const services = body?.services;
    if (!Array.isArray(services) || !services.every(isServiceValue)) {
      throw new BadRequestException('서비스 목록이 올바르지 않습니다.');
    }
    // 🔴 빈 값을 조건에 넣으면 TypeORM 이 조건을 버리고 아무 회원이나 준다.
    const where =
      typeof body.userId === 'string' && body.userId
        ? { id: body.userId }
        : typeof body.email === 'string' && body.email.trim()
          ? { email: body.email.trim() }
          : null;
    const user = where && (await this.users.findOneBy(where));
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    await this.grants.manager.transaction(async (manager) => {
      const repo = manager.getRepository(ApiServiceGrant);
      await repo.delete({
        userId: user.id,
        ...(services.length ? { service: Not(In(services)) } : {}),
      });
      if (services.length) {
        await repo
          .createQueryBuilder()
          .insert()
          .values(
            [...new Set(services)].map((service) => ({
              userId: user.id,
              service,
              grantedByUserId: req['userId'] as string,
            })),
          )
          .orIgnore()
          .execute();
      }
    });
    return this.list();
  }
}
