import {
  ingestionRunIdSchema, ingestionRunListQuerySchema, ingestionRunListResponseSchema,
  ingestionRunRequestSchema, ingestionRunResponseSchema, ingestionRunViewSchema,
  ingestionStatusQuerySchema, ingestionStatusResponseSchema, safeIngestionFailureSchema,
} from '@youth-kkultong/shared';
import type { IngestionRunView } from '@youth-kkultong/shared';

const id = '00000000-0000-4000-8000-000000000001';
const time = '2026-11-19T01:00:00.000Z';
const later = '2026-11-19T01:01:00.000Z';
const result = {
  counts: { NEW: 1, CHANGED: 2, UNCHANGED: 3, MISSING: 0 },
  reviewCreatedCount: 2, reviewSupersededCount: 1,
};
const failure = { stage: 'DATABASE' as const, reason: 'QUERY_FAILED', code: '40P01' };

/** 상태별 응답에 공통인 수집 실행 자료 */
function run(overrides: Partial<IngestionRunView> = {}): IngestionRunView {
  return {
    id, source: 'youthcenter', trigger: 'WEB', requestId: id, requestedBy: 'admin',
    status: 'SUCCESS', stage: 'COMPLETE', commitOutcome: 'COMMITTED', result, failures: [],
    acceptedAt: time, startedAt: time, collectedAt: later, finishedAt: later, updatedAt: later,
    ...overrides,
  };
}

describe('수집 접수와 실행 ID 계약', () => {
  it('UUID 접수와 선택적 상태 조회 ID를 받는다', () => {
    expect(ingestionRunRequestSchema.parse({ requestId: id })).toEqual({ requestId: id });
    expect(ingestionStatusQuerySchema.parse({})).toEqual({});
    expect(ingestionStatusQuerySchema.parse({ requestId: id })).toEqual({ requestId: id });
    expect(ingestionRunIdSchema.parse(id)).toBe(id);
  });

  it.each([undefined, null, '', 'not-uuid', [id], id.toUpperCase().replace('4', 'z')])(
    '잘못된 ID를 접수, 조회와 경로에서 거부한다: %j', (value) => {
      expect(ingestionRunRequestSchema.safeParse({ requestId: value }).success).toBe(false);
      // 선택 query의 undefined는 생략과 같으므로 그 밖의 값만 오류로 검사
      if (value !== undefined) expect(ingestionStatusQuerySchema.safeParse({ requestId: value }).success).toBe(false);
      expect(ingestionRunIdSchema.safeParse(value).success).toBe(false);
    },
  );
  it('추가 필드와 중복 query 배열을 거부한다', () => {
    expect(ingestionRunRequestSchema.safeParse({ requestId: id, trigger: 'CLI' }).success).toBe(false);
    expect(ingestionStatusQuerySchema.safeParse({ requestId: [id, id] }).success).toBe(false);
  });
});

describe('수집 실행 기록 목록 계약', () => {
  it('기본값과 허용된 표시 개수 및 안전한 마지막 offset을 받는다', () => {
    expect(ingestionRunListQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    for (const limit of [20, 50, 100]) {
      expect(ingestionRunListQuerySchema.parse({ page: '02', limit: String(limit) })).toEqual({ page: 2, limit });
    }
    const safePage = Math.floor(Number.MAX_SAFE_INTEGER / 100) + 1;
    expect(ingestionRunListQuerySchema.parse({ page: String(safePage), limit: '100' }).page).toBe(safePage);
    expect(ingestionRunListQuerySchema.safeParse({ page: String(safePage + 1), limit: '100' }).success).toBe(false);
  });

  it.each([{ page: '' }, { page: '0' }, { page: '-1' }, { page: '1.1' },
    { page: '1e2' }, { page: ['1', '1'] }, { page: String(Number.MAX_SAFE_INTEGER + 1) },
    { limit: '10' }, { limit: '50', extra: 'x' }, { limit: ['20', '20'] },
  ])('허용되지 않은 페이지 조건을 거부한다: %j', (query) => {
    expect(ingestionRunListQuerySchema.safeParse(query).success).toBe(false);
  });

  it('빈 목록과 상태 및 실행 방식이 섞인 목록을 표현한다', () => {
    expect(ingestionRunListResponseSchema.parse({ items: [], pagination: { page: 2, limit: 20, total: 0, totalPages: 0 } }).items).toEqual([]);
    const items = [
      run(),
      run({ trigger: 'CLI', requestId: null, requestedBy: null, status: 'FAILED', failures: [failure] }),
      run({ trigger: 'CRON', requestId: null, requestedBy: null, status: 'INTERRUPTED', finishedAt: null, failures: [failure] }),
    ];
    expect(ingestionRunListResponseSchema.parse({ items, pagination: { page: 1, limit: 20, total: 3, totalPages: 1 } }).items).toHaveLength(3);
    expect(ingestionRunResponseSchema.parse({ run: items[0] }).run).toEqual(items[0]);
  });
});

describe('수집 상태, DB 반영과 안전한 실패 응답', () => {
  it('접수, 진행, DB 확정 후 실패와 중단의 독립적인 상태를 허용한다', () => {
    const accepted = run({ status: 'ACCEPTED', stage: 'LOCK', commitOutcome: 'NOT_COMMITTED', result: null,
      startedAt: null, collectedAt: null, finishedAt: null, updatedAt: time });
    const running = run({ status: 'RUNNING', stage: 'DATABASE', commitOutcome: 'UNKNOWN', result: null,
      collectedAt: null, finishedAt: null });
    const failed = run({ status: 'FAILED', stage: 'LOG', failures: [failure] });
    const interrupted = run({ status: 'INTERRUPTED', stage: 'RUN_STATE', finishedAt: null, failures: [failure] });
    for (const item of [accepted, running, failed, interrupted]) {
      expect(ingestionRunViewSchema.safeParse(item).success).toBe(true);
    }
    expect(ingestionStatusResponseSchema.parse({
      source: 'youthcenter', checkedAt: later, isRunning: null, activityWarning: 'STATE_UNVERIFIED', currentRun: null,
      lastRun: interrupted, lastSuccessfulRun: null, requestedRun: null,
    }).requestedRun).toBeNull();
    expect(ingestionStatusResponseSchema.parse({
      source: 'youthcenter', checkedAt: later, isRunning: true, activityWarning: 'LOCK_WITHOUT_RUN', currentRun: null,
      lastRun: accepted, lastSuccessfulRun: run(), requestedRun: null,
    }).currentRun).toBeNull();
    expect(ingestionStatusResponseSchema.safeParse({
      source: 'youthcenter', checkedAt: later, isRunning: false, activityWarning: null, currentRun: null,
      lastRun: failed, lastSuccessfulRun: failed, requestedRun: null,
    }).success).toBe(false);
  });

  it('미확정 집계, 누락된 확정 건수와 상태에 맞지 않는 실패 정보를 거부한다', () => {
    for (const item of [
      run({ commitOutcome: 'UNKNOWN', result: null, collectedAt: later }),
      run({ commitOutcome: 'NOT_COMMITTED', result, collectedAt: null }),
      run({ result: null }),
      run({ status: 'SUCCESS', failures: [failure] }),
      run({ status: 'FAILED', failures: [] }),
      run({ status: 'INTERRUPTED', finishedAt: null, failures: [] }),
      run({ result: { ...result, counts: { ...result.counts, NEW: -1 } } }),
      run({ result: { ...result, reviewCreatedCount: 2_147_483_648 } }),
      run({ acceptedAt: '2026-11-19T10:00:00+09:00' }),
    ]) expect(ingestionRunViewSchema.safeParse(item).success).toBe(false);
  });

  it('원본 오류, 정책 ID, 비밀값과 임의 실패 필드를 거부한다', () => {
    expect(safeIngestionFailureSchema.parse(failure)).toEqual(failure);
    for (const item of [
      { ...failure, reason: 'DB password=secret' },
      { ...failure, reason: '<script>alert(1)</script>' },
      { ...failure, code: 'secret' },
      { ...failure, policyId: id },
      { ...failure, fields: ['apiKey'] },
      { ...failure, message: 'raw SQL' },
    ]) expect(safeIngestionFailureSchema.safeParse(item).success).toBe(false);
  });
});
