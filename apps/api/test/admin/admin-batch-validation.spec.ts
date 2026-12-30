import {
  adminReviewIdSchema, batchRejectSchema, batchReviewSchema, batchReviewStatusSchema,
} from '@youth-kkultong/shared';
import type {
  BatchRejectRequest, BatchReviewRequest, BatchReviewStatusRequest,
} from '@youth-kkultong/shared';

const id = 'abcdefab-cdef-4abc-8abc-abcdefabcdef';
const item = { id, contentHash: 'a'.repeat(64), baseContentHash: null };

/** 서로 다른 정상 UUID와 신규 및 변경 기준 해시를 가진 요청 준비 */
function items(count: number) {
  return Array.from({ length: count }, (_, index) => ({ ...item,
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    baseContentHash: index % 2 ? 'b'.repeat(64) : null }));
}

/** 공용 패키지의 실제 내보내기를 통해 일괄 입력 계약의 경계와 오류 위치 검증 */
describe('일괄 검수 입력 계약 (T3-18)', () => {
  it.each([1, 100])('%i건의 승인, 거절과 상태 재조회 요청을 허용한다', (count) => {
    const approve: BatchReviewRequest = { confirmYouthRelevance: true, items: items(count) };
    const reject: BatchRejectRequest = { items: approve.items, reason: '공통 사유' };
    const status: BatchReviewStatusRequest = { ids: approve.items.map((row) => row.id) };
    expect(batchReviewSchema.parse(approve)).toEqual(approve);
    expect(batchRejectSchema.parse(reject)).toEqual(reject);
    expect(batchReviewStatusSchema.parse(status)).toEqual(status);
  });

  it.each([0, 101])('%i건은 세 요청 모두 거부한다', (count) => {
    expect(batchReviewSchema.safeParse({ confirmYouthRelevance: true, items: items(count) }).success).toBe(false);
    expect(batchRejectSchema.safeParse({ items: items(count), reason: '사유' }).success).toBe(false);
    expect(batchReviewStatusSchema.safeParse({ ids: items(count).map((row) => row.id) }).success).toBe(false);
  });

  it('신규 계약의 UUID는 소문자로 바꾸고 기존 UUID 스키마는 보존한다', () => {
    const upper = id.toUpperCase();
    expect(batchReviewSchema.parse({ confirmYouthRelevance: true, items: [{ ...item, id: upper }] }).items[0].id).toBe(id);
    expect(batchRejectSchema.parse({ items: [{ ...item, id: upper }], reason: '사유' }).items[0].id).toBe(id);
    expect(batchReviewStatusSchema.parse({ ids: [upper] }).ids).toEqual([id]);
    expect(adminReviewIdSchema.parse(upper)).toBe(upper);
  });

  it.each([id, id.toUpperCase()])('같은 UUID와 대소문자만 다른 중복은 잘못된 두 번째 위치를 표시한다: %s', (duplicate) => {
    for (const [schema, body, path] of [
      [batchReviewSchema, { confirmYouthRelevance: true, items: [item, { ...item, id: duplicate }] }, ['items', 1, 'id']],
      [batchRejectSchema, { items: [item, { ...item, id: duplicate }], reason: '사유' }, ['items', 1, 'id']],
      [batchReviewStatusSchema, { ids: [id, duplicate] }, ['ids', 1]],
    ] as const) {
      const result = schema.safeParse(body);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues.some((issue) => JSON.stringify(issue.path) === JSON.stringify(path))).toBe(true);
    }
  });

  it.each([undefined, null, '', 'bad-id', id.replaceAll('-', ''), ` ${id}`, `${id}\n`, 1, [id]])(
    '잘못된 UUID를 세 요청에서 거부한다: %j', (value) => {
      expect(batchReviewSchema.safeParse({ confirmYouthRelevance: true, items: [{ ...item, id: value }] }).success).toBe(false);
      expect(batchRejectSchema.safeParse({ items: [{ ...item, id: value }], reason: '사유' }).success).toBe(false);
      expect(batchReviewStatusSchema.safeParse({ ids: [value] }).success).toBe(false);
    },
  );

  for (const field of ['contentHash', 'baseContentHash'] as const) {
    it.each([undefined, '', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64),
      ` ${'a'.repeat(64)}`, `${'a'.repeat(64)}\n`, 1, ['a'.repeat(64)]])(
      `${field} 오류 하나도 100건 요청 전체를 실패시키고 정확한 위치를 표시한다: %j`, (value) => {
        const rows = items(100);
        const body = { items: rows.map((row, index) => index === 57 ? { ...row, [field]: value } : row), reason: '사유' };
        for (const schema of [batchReviewSchema, batchRejectSchema]) {
          // 승인의 본문에는 사유를 넣지 않아 항목 오류만 확인
          const result = schema.safeParse(schema === batchReviewSchema ? { items: body.items, confirmYouthRelevance: true } : body);
          expect(result.success).toBe(false);
          if (!result.success) expect(result.error.issues.map((issue) => issue.path)).toContainEqual(['items', 57, field]);
        }
      },
    );
  }

  it('두 해시는 대소문자나 공백을 변환하지 않고 신규 기준 해시만 명시적 NULL을 허용한다', () => {
    for (const baseContentHash of [null, 'b'.repeat(64)]) {
      expect(batchReviewSchema.parse({ confirmYouthRelevance: true, items: [{ ...item, baseContentHash }] }).items[0]).toEqual({ ...item, baseContentHash });
    }
    expect(batchReviewSchema.safeParse({ confirmYouthRelevance: true, items: [{ ...item, contentHash: null }] }).success).toBe(false);
    const { baseContentHash: omitted, ...withoutBase } = item;
    expect(batchReviewSchema.safeParse({ confirmYouthRelevance: true, items: [withoutBase] }).success).toBe(false);
  });

  it.each(['가', '가'.repeat(1000), '<script>사유 원문</script>\n  다음 줄'])('공통 사유는 trim 후 경계를 검사하고 내부 원문을 보존한다', (reason) => {
    expect(batchRejectSchema.parse({ items: [item], reason: ` \t${reason}\n ` }).reason).toBe(reason);
  });

  it.each([undefined, null, '', ' \t\n\u3000', '가'.repeat(1001), 1, ['사유'], { text: '사유' }])('잘못된 공통 사유를 거부한다: %j', (reason) => {
    expect(batchRejectSchema.safeParse({ items: [item], reason }).success).toBe(false);
  });

  it.each([undefined, null, [], '', 1, {}, { items: null }, { items: {} }, { items: [null] },
    { items: [item], extra: true }, { items: [{ ...item, reason: '개별 사유' }] },
    { items: [{ ...item, status: 'APPROVED' }] }, { items: [{ ...item, raw: {} }] }])('누락과 잘못된 구조 및 추가 필드를 승인과 거절에서 거부한다: %j', (body) => {
    const approval = body && typeof body === 'object' ? { ...body, confirmYouthRelevance: true } : body;
    expect(batchReviewSchema.safeParse(approval).success).toBe(false);
    expect(batchRejectSchema.safeParse(body && typeof body === 'object' ? { ...body, reason: '사유' } : body).success).toBe(false);
  });

  it('승인에 사유를 보내거나 상태 재조회에 해시 등 추가 필드를 보내면 거부한다', () => {
    expect(batchReviewSchema.safeParse({ confirmYouthRelevance: true, items: [item], reason: '사유' }).success).toBe(false);
    for (const body of [undefined, null, [], {}, { ids: null }, { ids: id }, { ids: [item] },
      { ids: [id], contentHash: item.contentHash }, { ids: [id], items: [item] }]) {
      expect(batchReviewStatusSchema.safeParse(body).success).toBe(false);
    }
  });
});
