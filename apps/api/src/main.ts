import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { ENVIRONMENT, loadEnvironmentValues } from './common/environment';
import type { Environment } from './common/environment';
import { createRequestProtection, isBatchReviewRequest } from './common/request-protection';
import { AdminModule } from './modules/admin/admin.module';
import type { AdminRequest } from './modules/admin/guards/admin.guard';
import { IngestionScheduleModule } from './modules/ingestion/ingestion-schedule.module';
import { IngestionRunsService } from './modules/ingestion/services/ingestion-runs.service';

/** API 경로 접두사, 보안, CORS, 본문 파서, 오류 필터 등 설정 */
export function configureApplication(
  app: INestApplication,
  origins: string[] = ['http://localhost:3000', 'http://127.0.0.1:3000']
): void {
  // 보안 헤더 설정 (HSTS는 비활성화)
  app.useSecurityHeaders({ strictTransportSecurity: false });

  // CORS 설정 (허용 도메인, 메서드 지정)
  app.enableCors({
    origin: origins,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type'],
    credentials: false
  });

  // 요청 보호 미들웨어 적용
  app.use(createRequestProtection());

  // 현재 Express 어댑터의 본문 파서를 사용
  const adapter = app.getHttpAdapter();
  if (!adapter.useBodyParser) throw new Error('JSON 본문 파서를 제공하는 HTTP 어댑터가 필요합니다.');
  /** 빈 JSON 입력과 실제 본문을 구분해 관리자 요청 검증에 전달 */
  const verifyJsonBody = (request: AdminRequest, _response: unknown, bytes: Buffer): void => {
    request.hasJsonBody = bytes.length > 0;
  };
  // 특정 경로 요청은 큰 파서로 먼저 읽어서 64Kib 까지 허용
  adapter.useBodyParser('json', false, {
    type: isBatchReviewRequest,
    limit: 64 * 1024, // 64KiB 허용
    inflate: false,
    verify: verifyJsonBody,
  });
  // 앞 파서가 읽기를 마친 본문은 건너뛰므로 16KiB로 다시 제한되지 않음
  adapter.useBodyParser('json', false, {
    limit: 16 * 1024, // 16KiB 허용
    inflate: false,
    verify: verifyJsonBody,
  });

  // 전역 API 경로
  app.setGlobalPrefix('api/v1');
  // 전역 예외처리 필터
  app.useGlobalFilters(new ApiExceptionFilter());
  // 외부 연결을 순차적으로 안전하게 정리 후 앱 종료
  app.enableShutdownHooks();
}

/** NestJS 앱을 생성하고, API 공통 설정을 적용 */
export async function createApplication(httpValues: Record<string, unknown> = loadEnvironmentValues()): Promise<INestApplication> {
  // 사용할 모듈들 정의 (기본 모듈 + Admin, Ingestion 모듈)
  const httpModule = {
    module: AppModule,
    imports: [
      AdminModule.forHttp(httpValues),
      IngestionScheduleModule.forHttp(httpValues)
    ]
  };
  // NestJS 앱 생성 (bodyParser는 위에서 수동으로 설정하므로 false 처리)
  const app = await NestFactory.create(httpModule, { abortOnError: false, bodyParser: false });

  try {
    // 환경변수에서 가져온 CORS 주소와 함께 공통 설정 적용
    configureApplication(app, app.get<Environment>(ENVIRONMENT).API_CORS_ORIGINS);
    // 서버가 요청을 받기 전에 출처별로 중단된 실행을 정리하고 다른 프로세스의 수집은 유지
    for (const source of ['youthcenter', 'gov24'] as const) {
      try { await app.get(IngestionRunsService).recover(source); }
      catch { Logger.warn(`${source} 수집 실행 상태를 확인하지 못했습니다. 후속 상태 조회에서 다시 확인합니다.`, 'Bootstrap'); }
    }
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

/** API 서버를 4000번 포트로 시작, 실패 시 앱 자원을 정리 */
async function bootstrap(): Promise<void> {
  const app = await createApplication();
  try {
    await app.listen(4000, '0.0.0.0');
  } catch (error) {
    await app.close();
    throw error;
  }
}

// 이 파일을 터미널에서 직접 실행할 때만 서버 구동 시작
if (require.main === module) {
  void bootstrap().catch((error: unknown) => {
    Logger.error(
      'API 서버를 시작하지 못했습니다.',
      error instanceof Error ? error.stack : String(error),
      'Bootstrap',
    );
    process.exitCode = 1;
  });
}
