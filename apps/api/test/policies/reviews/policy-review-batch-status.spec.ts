import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { PolicyReviewsReadService } from '../../../src/modules/policies/services/reviews/policy-reviews-read.service';
import type { PolicyReviewRepository } from '../../../src/modules/policies/repositories/policy-review.repository';
import type { PolicyReview } from '../../../src/modules/policies/entities/policy-review.entity';

/** 응답을 지연하거나 실패시키는 DB 대기 작업 준비 */
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
/** 단일 상태 조회의 연결 확보와 반환만 재현 */
function fixture() {
  const client = { connection: { stream: { destroy: jest.fn() } } };
  const runner = { manager: {}, connect: jest.fn(async () => client), release: jest.fn(async () => {}), releasePostgresConnection: jest.fn(async () => {}) };
  const read = jest.fn(async () => [] as PolicyReview[]);
  const service = new PolicyReviewsReadService({ createQueryRunner: () => runner } as unknown as DataSource,
    { findBatchStatus: read } as unknown as PolicyReviewRepository);
  return { service, runner, read, client };
}

describe('상태 재조회의 대기 상한과 연결 정리', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.spyOn(Logger, 'error').mockImplementation(() => {}); });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
  it('풀 확보 5초 후 종료하고 늦게 얻은 연결은 폐기하며 SELECT를 시작하지 않는다', async () => {
    const f = fixture(); const late = deferred<typeof f.client>();
    f.runner.connect.mockReturnValue(late.promise);
    const result = f.service.findBatchStatus(['id']).catch((e) => e);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ code: 'ETIMEDOUT' });
    late.resolve(f.client); await jest.advanceTimersByTimeAsync(0);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
  });
  it.each(['success', 'failure'])('조회 30초 후 종료하며 늦은 %s는 결과로 전달하지 않는다', async (lateOutcome) => {
    const f = fixture(); const late = deferred<PolicyReview[]>();
    f.read.mockReturnValue(late.promise);
    const result = f.service.findBatchStatus(['id']).catch((e) => e);
    await jest.advanceTimersByTimeAsync(30000);
    expect(await result).toMatchObject({ code: 'ETIMEDOUT' });
    if (lateOutcome === 'success') late.resolve([]); else late.reject(new Error('private SQL'));
    await jest.advanceTimersByTimeAsync(0);
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(f.runner.release).not.toHaveBeenCalled();
    expect(JSON.stringify((Logger.error as jest.Mock).mock.calls)).toContain('READ / OPERATION_TIMEOUT');
  });
  it.each(['failure', 'hang'])('조회 성공 뒤 반환 %s도 5초 이내 연결을 폐기하고 관측 결과를 유지한다', async (mode) => {
    const f = fixture();
    if (mode === 'failure') f.runner.release.mockRejectedValue(new Error('private release'));
    else f.runner.release.mockReturnValue(new Promise(() => {}));
    const result = f.service.findBatchStatus(['id']);
    await jest.advanceTimersByTimeAsync(5000);
    expect(await result).toMatchObject({ items: [{ id: 'id', found: false }] });
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((Logger.error as jest.Mock).mock.calls)).not.toContain('private');
  });
  it('연결 폐기 대기도 5초에 끝나고 로그 실패가 자원 정리를 막지 않는다', async () => {
    const f = fixture(); f.read.mockRejectedValue(new Error('private SQL'));
    f.runner.releasePostgresConnection.mockReturnValue(new Promise(() => {}));
    (Logger.error as jest.Mock).mockImplementation(() => { throw new Error('private log'); });
    const result = f.service.findBatchStatus(['id']).catch((e) => e);
    await jest.advanceTimersByTimeAsync(5000);
    expect((await result).message).toBe('private SQL');
    expect(f.client.connection.stream.destroy).toHaveBeenCalledTimes(1);
  });
});
