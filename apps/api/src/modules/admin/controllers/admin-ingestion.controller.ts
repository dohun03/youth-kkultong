import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import type {
  IngestionRunListQuery, IngestionRunListResponse, IngestionRunResponse, IngestionStatusQuery, IngestionStatusResponse,
} from '@youth-kkultong/shared';
import { ingestionRunIdSchema, ingestionRunListQuerySchema, ingestionStatusQuerySchema } from '@youth-kkultong/shared';
import { ZodValidationPipe } from '../../../common/zod-validation.pipe';
import { IngestionRunsService } from '../../ingestion/services/ingestion-runs.service';

/** 인증된 관리자에게 현재 수집 상태와 실행 기록 조회 경로 제공 */
@Controller('admin/ingestion')
export class AdminIngestionController {
  constructor(@Inject(IngestionRunsService) private readonly runs: IngestionRunsService) {}

  /** 실제 잠금 상태와 최근 실행 및 요청 ID의 접수 여부 조회 */
  @Get('status')
  status(@Query(new ZodValidationPipe(ingestionStatusQuerySchema)) query: IngestionStatusQuery): Promise<IngestionStatusResponse> {
    return this.runs.findStatus(query);
  }

  /** 전체 실행 상태와 실행 경로를 포함한 기록 목록 조회 */
  @Get('runs')
  list(@Query(new ZodValidationPipe(ingestionRunListQuerySchema)) query: IngestionRunListQuery): Promise<IngestionRunListResponse> {
    return this.runs.findList(query);
  }

  /** 실행 UUID로 상세 조회 */
  @Get('runs/:id')
  detail(@Param('id', new ZodValidationPipe(ingestionRunIdSchema)) id: string): Promise<IngestionRunResponse> {
    return this.runs.findById(id);
  }
}
