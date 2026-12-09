import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import type {
  IngestionRunListQuery, IngestionRunListResponse, IngestionRunRequest, IngestionRunResponse, IngestionStatusQuery, IngestionStatusResponse,
} from '@youth-kkultong/shared';
import { ingestionRunIdSchema, ingestionRunListQuerySchema, ingestionRunRequestSchema, ingestionStatusQuerySchema } from '@youth-kkultong/shared';
import { ZodValidationPipe } from '../../../common/zod-validation.pipe';
import { IngestionRunsService } from '../../ingestion/services/ingestion-runs.service';
import { IngestionService } from '../../ingestion/services/ingestion.service';
import type { AdminRequest } from '../guards/admin.guard';

/** 인증된 관리자에게 현재 수집 상태와 실행 기록 조회 경로 제공 */
@Controller('admin/ingestion')
export class AdminIngestionController {
  constructor(
    @Inject(IngestionRunsService) private readonly runs: IngestionRunsService,
    @Inject(IngestionService) private readonly ingestion: IngestionService,
  ) {}

  /** 인증된 처리자의 웹 요청 접수 후 신규 202 또는 기존 실행 200 반환 */
  @Post('runs')
  async start(
    @Body(new ZodValidationPipe(ingestionRunRequestSchema)) body: IngestionRunRequest,
    @Req() request: AdminRequest,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<IngestionRunResponse> {
    const { run, created } = await this.ingestion.startWebRun(body.requestId, request.admin!.username, body.source);
    response.statusCode = created ? 202 : 200;
    return { run };
  }

  /** 실제 잠금 상태와 최근 실행 및 요청 ID의 접수 여부 조회 */
  @Get('status')
  status(@Query(new ZodValidationPipe(ingestionStatusQuerySchema)) query: IngestionStatusQuery): Promise<IngestionStatusResponse> {
    return this.runs.findStatus(query);
  }

  /** 선택한 출처의 실행 상태와 실행 경로를 포함한 기록 목록 조회 */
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
