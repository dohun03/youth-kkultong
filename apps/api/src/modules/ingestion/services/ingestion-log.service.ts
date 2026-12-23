import { randomUUID } from 'node:crypto';
import type { PageAttempt } from '../sources/page-attempt';
import { QueryFailedError } from 'typeorm';
import type { Gov24Endpoint, IngestionCommitOutcome, IngestionRunStage, IngestionRunTrigger, IngestionSource, SafeIngestionFailure } from '@youth-kkultong/shared';
import { PolicyWriteBusyError } from '../../policies/repositories/policy-write-lock';
import { PolicyCollectionCommitError } from '../../policies/services/collection/policy-collection-write.service';
import { Gov24Error } from '../sources/gov24/gov24-page';
import { IngestionError } from '../errors/ingestion-error';
import { YouthCenterCollectionValidationError, YouthCenterPageValidationError } from '../sources/youth-center/youth-center-page.validation';
import { YouthCenterResponseValidationError } from '../sources/youth-center/youth-center-response.schema';
import { YouthCenterPageError, YouthCenterRequestError } from '../sources/youth-center/youth-center.client';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { appendFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ENVIRONMENT } from '../../../common/environment';
import type { Environment } from '../../../common/environment';
import type { PolicyCollectionSaveResult } from '../../policies/services/collection/policy-collection-write.service';

/** 테스트에서 로그를 임시 폴더에 저장할 때 사용하는 설정 이름 */
export const INGESTION_LOG_DIRECTORY = Symbol('INGESTION_LOG_DIRECTORY');

/** 파일 진단에만 포함하는 정책 식별자와 검증 필드 */
export interface IngestionFailure extends SafeIngestionFailure {
  policyId?: string;
  fields?: string[];
}

/** 한 줄에 기록할 수집 진행 상황과 결과 */
export interface IngestionLogEntry {
  runId: string;
  source: IngestionSource;
  trigger: IngestionRunTrigger;
  event: 'RUN_STARTED' | 'PAGE_ATTEMPT' | 'SAVE_ATTEMPT' | 'WORK_FINISHED' | 'RUN_FINISHED';
  stage: IngestionRunStage;
  status: 'RUNNING' | 'SUCCESS' | 'FAILED' | 'ALREADY_RUNNING';
  counts: Pick<PolicyCollectionSaveResult['counts'], 'NEW' | 'CHANGED' | 'UNCHANGED'> | null;
  missingCount: number | null;
  reviewCreatedCount: number | null;
  reviewSupersededCount: number | null;
  commitOutcome: IngestionCommitOutcome;
  endpoint?: Gov24Endpoint;
  pageNum?: number;
  attempts?: number;
  saveAttempts: number;
  saved: boolean | null;
  failures?: IngestionFailure[];
}

/** 접수 전에도 진단을 남길 수 있도록 임시 ID를 부여하고 접수 후 실제 실행 ID로 교체 */
export function createRunProgress(source: IngestionSource, trigger: IngestionRunTrigger): IngestionLogEntry {
  return {
    runId: randomUUID(), source, trigger, event: 'RUN_STARTED', stage: 'LOCK', status: 'RUNNING', saveAttempts: 0,
    counts: { NEW: 0, CHANGED: 0, UNCHANGED: 0 }, missingCount: 0, reviewCreatedCount: 0,
    reviewSupersededCount: 0, commitOutcome: 'NOT_COMMITTED', saved: false,
  };
}

/** 오류 종류를 확인해 실패 단계, 원인 코드, 페이지 번호 등 로그에 허용된 진단 정보로 변환 */
export function describeFailure(error: unknown, stage: IngestionRunStage): IngestionFailure[] {
  // 수집 작업과 연결 정리에서 함께 발생한 오류를 각각의 실패 정보로 펼침
  if (error instanceof AggregateError) return error.errors.flatMap((item: unknown) => describeFailure(item, stage));
  // 정부24 오류의 진단 값에는 문제가 발생한 엔드포인트와 페이지도 포함될 수 있음
  if (error instanceof Gov24Error) return [error.failure];
  if (error instanceof IngestionError) return [{
    stage: error.stage, reason: error.reason, policyId: error.policyId, fields: error.field ? [error.field] : undefined,
  }];
  if (error instanceof PolicyWriteBusyError) return [{ stage: 'DATABASE', reason: 'BUSY' }];
  if (error instanceof PolicyCollectionCommitError) return [{ stage: 'DATABASE', reason: 'COMMIT_OUTCOME_UNKNOWN' }];
  if (error instanceof YouthCenterPageError) return [{
    stage: 'API', reason: `${error.reason}_${error.failure}`, pageNum: error.pageNum, attempts: error.attempts, httpStatus: error.httpStatus,
  }];
  if (error instanceof YouthCenterRequestError) return [{ stage: 'API', reason: error.kind, pageNum: error.pageNum }];
  if (error instanceof YouthCenterResponseValidationError) return [{
    stage: 'PAGE_VALIDATION', reason: 'INVALID_RESPONSE', fields: error.fields, pageNum: error.pageNum, attempts: error.attempts,
  }];
  if (error instanceof YouthCenterPageValidationError) return [{
    stage: 'PAGE_VALIDATION', reason: error.reason, fields: [error.field], policyId: error.details.policyId,
    pageNum: error.pageNum, attempts: error.attempts,
  }];
  if (error instanceof YouthCenterCollectionValidationError) return [{
    stage: 'COLLECTION_VALIDATION', reason: error.reason, policyId: error.details.policyId, pageNum: error.pageNum, attempts: error.attempts,
  }];
  // DB 오류는 SQL이나 매개변수에 비밀정보가 섞일 수 있으므로 5자리 오류 코드만 추출
  if (error instanceof QueryFailedError) {
    const code = 'code' in error.driverError && typeof error.driverError.code === 'string' && /^[0-9A-Z]{5}$/.test(error.driverError.code)
      ? error.driverError.code : undefined;
    return [{ stage: 'DATABASE', reason: 'QUERY_FAILED', code }];
  }
  return [{ stage, reason: 'UNEXPECTED_ERROR' }];
}

/** DB 커밋 상태와 저장 건수를 로그용 데이터로 변환 (반영 여부가 불확실하면 saved를 null로 표시) */
export function logResult(commitOutcome: IngestionCommitOutcome, result: PolicyCollectionSaveResult | null) {
  return {
    commitOutcome, saved: commitOutcome === 'UNKNOWN' ? null : commitOutcome === 'COMMITTED',
    counts: result ? { NEW: result.counts.NEW, CHANGED: result.counts.CHANGED, UNCHANGED: result.counts.UNCHANGED } : null,
    missingCount: result?.counts.MISSING ?? null, reviewCreatedCount: result?.reviewCreatedCount ?? null,
    reviewSupersededCount: result?.reviewSupersededCount ?? null,
  };
}

/** 로그 쓰기 작업을 최대 5초까지만 기다려 파일이나 경고 출력 지연으로 수집이 멈추는 상황 방지 */
async function writeWithLimit(operation: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new IngestionError('LOG', 'OPERATION_TIMEOUT')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

/** 수집 진행 상황을 파일에 기록하고, 기록 실패는 경고로 출력해 수집 결과와 분리 */
@Injectable()
export class IngestionLogService {
  private readonly logger = new Logger(IngestionLogService.name);

  constructor(
    @Inject(ENVIRONMENT) private readonly environment: Environment,
    @Optional() @Inject(INGESTION_LOG_DIRECTORY) private readonly directory = resolve(__dirname, '../../../../../../logs'),
  ) {}

  /** 요청 위치를 진행 상태에 남기고 직전 실패는 해당 시도의 로그에만 기록 */
  async writePageAttempt(progress: IngestionLogEntry, attempt: PageAttempt): Promise<void> {
    const { endpoint, pageNum, attempts, previousFailure } = attempt;
    Object.assign(progress, { endpoint, pageNum, attempts });
    await this.write({ ...progress, event: 'PAGE_ATTEMPT', failures: previousFailure ? [previousFailure] : [] });
  }

  /** 저장 시도 번호와 재시도를 일으킨 DB 충돌을 기록 */
  async writeSaveAttempt(progress: IngestionLogEntry, attempts: number, previousError?: unknown): Promise<void> {
    progress.saveAttempts = attempts;
    await this.write({
      ...progress, event: 'SAVE_ATTEMPT', failures: previousError ? describeFailure(previousError, 'DATABASE') : [],
    });
  }

  /** 진단 정보를 안전한 JSON 한 줄로 만들어 파일에 저장하고, 실패 시 경고 출력 수단을 순서대로 시도 */
  async write(entry: IngestionLogEntry, destination: 'file' | 'warning' = 'file'): Promise<void> {
    let line = '';
    let warning = 'RUN_STATE_RECORD_FAILED';
    try {
      // 비밀정보를 가리고 허용된 필드만 추려 파일과 경고 출력에 공통으로 사용할 문자열 생성
      line = this.serialize(entry);
      if (destination === 'file') {
        await writeWithLimit(this.append(line));
        return;
      }
    } catch (error) {
      warning = error instanceof IngestionError ? error.reason : 'FILE_LOG_FAILED';
    }
    // 파일 기록 실패 또는 명시적인 경고 요청은 Nest 기본 로거로 출력
    try { await writeWithLimit(Promise.resolve(this.logger.warn(`${warning} ${line}`))); }
    catch {
      // 기본 로거도 실패하면 비밀정보가 없는 고정 경고 문구를 표준 오류 출력으로 전달
      try { process.stderr.write('수집 진단 경고 FILE_AND_FALLBACK_FAILED\n'); } catch { /* 출력 수단 소진 */ }
    }
  }

  /** 로그 폴더와 파일을 생성해 실행 계정만 접근할 권한을 지정하고, 파일 끝에 이벤트 한 줄 추가 */
  private async append(line: string): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await appendFile(resolve(this.directory, 'policies-import.jsonl'), `${line}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  /** 기록할 필드를 명시적으로 선택하고 API 키, DB 접속 주소, 비밀번호를 가린 JSON 문자열 생성 */
  private serialize(entry: IngestionLogEntry): string {
    // 허용한 항목만 복사해 실수로 원본 응답이나 DB 오류를 넘겨도 기록하지 않음
    const record = {
      timestamp: new Date().toISOString(), runId: entry.runId, source: entry.source, trigger: entry.trigger, event: entry.event,
      stage: entry.stage, status: entry.status,
      counts: entry.counts === null ? null : { NEW: entry.counts.NEW, CHANGED: entry.counts.CHANGED, UNCHANGED: entry.counts.UNCHANGED },
      missingCount: entry.missingCount, reviewCreatedCount: entry.reviewCreatedCount,
      reviewSupersededCount: entry.reviewSupersededCount,
      commitOutcome: entry.commitOutcome,
      endpoint: entry.endpoint, pageNum: entry.pageNum, attempts: entry.attempts, saveAttempts: entry.saveAttempts, saved: entry.saved,
      failures: entry.failures?.map((failure) => ({
        stage: failure.stage, reason: failure.reason, endpoint: failure.endpoint, pageNum: failure.pageNum, attempts: failure.attempts,
        policyId: failure.policyId, fields: failure.fields, code: failure.code, httpStatus: failure.httpStatus,
      })),
    };
    // 정책 ID·필드명에 비밀값이 섞여 들어온 경우도 파일과 기본 로그에서 제거
    const password = new URL(this.environment.DATABASE_URL).password;
    const secrets = [this.environment.YOUTH_CENTER_API_KEY, this.environment.DATABASE_URL, password];
    // 정부24는 설정에 넣은 키 문자열과 실제 인증 헤더에 쓰는 변환 후 값 모두 마스킹
    const gov24Key = this.environment.GOV24_API_KEY?.trim();
    if (gov24Key) {
      secrets.push(gov24Key);
      try { secrets.push(decodeURIComponent(gov24Key)); } catch { /* 확인한 원본 키를 제거 */ }
    }
    try { secrets.push(decodeURIComponent(password)); } catch { /* 잘못 인코딩된 비밀번호는 원문으로 제거 */ }
    return JSON.stringify(record, (_key, value: unknown) => {
      if (typeof value !== 'string') return value;
      return secrets.reduce<string>((text, secret) => secret ? text.replaceAll(secret, '[REDACTED]') : text, value);
    });
  }
}
