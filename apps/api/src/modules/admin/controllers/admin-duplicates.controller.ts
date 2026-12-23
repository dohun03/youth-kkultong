import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { DuplicateQuery, GroupDecision, RelationDecision } from '@youth-kkultong/shared';
import { duplicateIdSchema, duplicateQuerySchema, groupDecisionSchema, relationDecisionSchema } from '@youth-kkultong/shared';
import { ZodValidationPipe } from '../../../common/zod-validation.pipe';
import { DuplicateReadService } from '../../policies/services/reviews/duplicate-read.service';
import { DuplicateDecisionService } from '../../policies/services/reviews/duplicate-decision.service';
import type { AdminRequest } from '../guards/admin.guard';

const idPipe = new ZodValidationPipe(duplicateIdSchema);

/** 인증한 관리자의 중복 관계 조회와 그룹 편집 요청을 검증 */
@Controller('admin')
export class AdminDuplicatesController {
  constructor(
    @Inject(DuplicateReadService) private readonly read: DuplicateReadService,
    @Inject(DuplicateDecisionService) private readonly decisions: DuplicateDecisionService,
  ) {}

  /** 중복 관계 목록 조회 */
  @Get('duplicate-relations')
  list(@Query(new ZodValidationPipe(duplicateQuerySchema)) query: DuplicateQuery) {
    return this.read.list(query);
  }

  /** 두 원본과 관련 그룹을 비교 */
  @Get('duplicate-relations/:id')
  detail(@Param('id', idPipe) id: string) {
    return this.read.detail(id);
  }

  /** 확인한 버전과 인증한 관리자 이름으로 쌍의 판단을 기록 */
  @Post('duplicate-relations/:id/decision')
  @HttpCode(200)
  decidePair(@Param('id', idPipe) id: string, @Body(new ZodValidationPipe(relationDecisionSchema)) body: RelationDecision,
    @Req() request: AdminRequest) {
    return this.decisions.decidePair(id, body, request.admin!.username);
  }

  /** 현재 대표와 구성원, 이력 조회 */
  @Get('duplicate-groups/:id')
  group(@Param('id', idPipe) id: string) {
    return this.read.group(id);
  }

  /** 대표를 변경하거나 구성원 연결 해제 */
  @Post('duplicate-groups/:id/decision')
  @HttpCode(200)
  decideGroup(@Param('id', idPipe) id: string, @Body(new ZodValidationPipe(groupDecisionSchema)) body: GroupDecision,
    @Req() request: AdminRequest) {
    return this.decisions.decideGroup(id, body, request.admin!.username);
  }
}
