import { hashPolicyContent } from '../../normalization/policy-content-hash';
import { gov24Endpoints } from './gov24-page';
import type { Gov24RawPolicy } from './gov24-page';

/** 저장된 세 원본 행이 같은 서비스 ID에 속하는지 확인 */
export function isGov24Snapshot(raw: Record<string, unknown>, externalId: string): raw is Gov24RawPolicy {
  if (!/^[A-Za-z0-9]{1,64}$/.test(externalId)) return false;

  // 검수 후보로 저장하기 전에 세 엔드포인트의 원본이 모두 있고 각 행의 서비스 ID가 정책의 외부 ID와 같은지 재확인
  if (!gov24Endpoints.every((endpoint) => {
    const row = raw[endpoint];
    return row !== null && typeof row === 'object' && !Array.isArray(row)
      && Object.hasOwn(row, '서비스ID') && (row as Record<string, unknown>)['서비스ID'] === externalId;
  })) return false;
  // 목록 제목은 수집할 때부터 필수이므로 보관된 원본에서도 확인
  const title = (raw.serviceList as Record<string, unknown>)['서비스명'];
  return typeof title === 'string' && title.trim().length > 0;
}

/** 합친 세 원문에서 목록 조회수만 뺀 내용 지문을 생성 */
export function createGov24PolicyContentHash(raw: Gov24RawPolicy): string {
  // 조회수만 오른 경우 본문 변경으로 분류되는 것을 막기 위해 해시 입력에서만 목록 조회수를 제외
  const { 조회수: _views, ...serviceList } = raw.serviceList;
  // 객체의 키 순서가 바뀌어도 같은 지문을 얻도록 공통 직렬화와 해시 함수 사용
  return hashPolicyContent({ ...raw, serviceList }, raw.serviceList['서비스ID'] as string);
}
