import { QueryFailedError } from 'typeorm';

/** PostgreSQL의 교착 또는 직렬화 실패인지 판별. 실제 재시도는 호출부에서 롤백 확인 후 결정 */
export function isRetryableConflict(error: unknown): boolean {
  if (!(error instanceof QueryFailedError)) return false;
  const code = error.driverError?.code;
  return code === '40P01' || code === '40001';
}
