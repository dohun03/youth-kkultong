import { IngestionError } from '../../errors/ingestion-error';
import { hashPolicyContent } from '../../normalization/policy-content-hash';
import type { YouthCenterRawPolicy } from './youth-center-response.schema';

/** 조회수만 제외한 원본 전체에서 내용 변경 판정용 SHA-256 해시를 생성 */
export function createYouthCenterPolicyContentHash(raw: YouthCenterRawPolicy): string {
  try {
    const content = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'inqCnt'));
    return hashPolicyContent(content, raw.plcyNo);
  } catch (error) {
    if (error instanceof IngestionError) throw error;
    // 원본 필드를 읽는 중 발생한 예상 밖 오류도 안전한 원인 코드로 전달
    throw new IngestionError('HASH', 'HASH_FAILED', raw.plcyNo, '$');
  }
}
