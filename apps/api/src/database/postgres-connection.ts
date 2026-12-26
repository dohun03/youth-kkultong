import type { QueryRunner } from 'typeorm';

/** 롤백, 잠금 해제, 연결 정리 작업별 최대 대기 시간 */
export const CLEANUP_WAIT_MS = 5000;

/** pg 드라이버에서 물리 소켓을 종료할 때 사용하는 속성 */
export interface PostgresClient {
  connection: { stream: { destroy(): void } };
}

/** 풀에서 연결을 제거할 때 사용하는 TypeORM의 PostgreSQL 전용 메서드 */
type PostgresRunner = QueryRunner & { releasePostgresConnection(error: Error): Promise<void> };

/** 제한 시간이 지나면 호출부에서 연결의 중단 상태를 기록하고 반환한 오류로 대기를 종료 */
export async function waitForDb<T>(operation: Promise<T>, milliseconds: number, onTimeout: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(onTimeout()), milliseconds);
    });
    // 대기가 끝나도 이미 전송한 SQL은 실행 중일 수 있으므로 호출부에서 후속 작업을 차단
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 중단된 연결의 소켓을 닫고, 소켓 정리에 실패해도 풀에서 연결을 제거 */
export async function discardPostgresConnection(
  runner: QueryRunner,
  client: PostgresClient,
  options: {
    reason: Error;
    timeoutError: Error;
    onSocketError: (error: unknown) => void | Promise<void>;
  },
): Promise<void> {
  try {
    client.connection.stream.destroy();
  } catch (error) {
    await options.onSocketError(error);
  } finally {
    // 오류를 전달하면 풀에서 이 연결을 다른 요청에 재사용하지 않음
    const postgres = runner as PostgresRunner;
    await waitForDb(postgres.releasePostgresConnection(options.reason), CLEANUP_WAIT_MS, () => options.timeoutError);
  }
}
