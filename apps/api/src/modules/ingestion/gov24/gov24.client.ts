import { Inject, Injectable } from '@nestjs/common';
import type { Gov24Endpoint } from '@youth-kkultong/shared';
import type { PageAttemptObserver } from '../services/page-attempt';
import { Gov24PageRequest } from './gov24-page-request';
import type { Gov24PageResult } from './gov24-page-request';
import { ENVIRONMENT } from '../../../common/environment';
import type { Environment } from '../../../common/environment';
import { serializePolicyContent } from '../normalization/policy-content-hash';
import { GOV24_PAGE_SIZE, Gov24Error, gov24Endpoints } from './gov24-page';
import type { Gov24RawPolicy, Gov24Row } from './gov24-page';

/** 페이지 재조회에서 목록의 조회수만 제외한 전체 응답을 비교 */
function pageFingerprint(endpoint: Gov24Endpoint, page: Gov24PageResult['page']): string {
  const data = endpoint === 'serviceList' ? page.data.map(({ 조회수: _views, ...row }) => row) : page.data;
  // 객체의 키 순서만 정렬하고 행 배열의 순서는 유지해 첫 페이지의 순서 변경도 감지
  return serializePolicyContent({ ...page, data }, 'FIRST_PAGE');
}

/** 정부24 API 엔드포인트(요청 경로)별로 페이지를 검증하고 서비스 ID로 같은 정책의 원본 세 행을 결합 */
@Injectable()
export class Gov24Client {
  constructor(@Inject(ENVIRONMENT) private readonly environment: Environment) {}

  /** 목록·상세·지원조건의 첫 페이지로 호출량을 확인한 뒤 전수 수집과 ID 결합 */
  async collectPolicies(onAttempt?: PageAttemptObserver): Promise<Gov24RawPolicy[]> {
    // 수집마다 요청 관리 객체를 새로 만들고, 세 엔드포인트의 호출 횟수와 경과 시간을 한곳에서 계산
    const requests = new Gov24PageRequest(this.environment.GOV24_API_KEY, onAttempt);

    // 세 응답의 첫 페이지로 총 건수가 같은지 확인하고 남은 요청 수를 계산
    const firstPages = {
      serviceList: await requests.fetchPageWithRetry('serviceList', 1),
      serviceDetail: await requests.fetchPageWithRetry('serviceDetail', 1),
      supportConditions: await requests.fetchPageWithRetry('supportConditions', 1),
    };
    // 빈 응답을 저장하면 기존 정책이 모두 누락 처리될 수 있어 전체 건수가 0이면 수집 중단
    const total = firstPages.serviceList.page.totalCount;
    if (total === 0) throw new Gov24Error({ stage: 'COLLECTION_VALIDATION', reason: 'EMPTY_COLLECTION' });
    for (const endpoint of gov24Endpoints) {
      if (firstPages[endpoint].page.totalCount !== total) {
        throw new Gov24Error({ stage: 'COLLECTION_VALIDATION', reason: 'ENDPOINT_COUNT_MISMATCH', endpoint, pageNum: 1 });
      }
    }
    // 1,000건으로 나눈 뒤 올림하여 마지막 페이지에 남은 일부까지 포함
    const pageCount = Math.ceil(total / GOV24_PAGE_SIZE);
    // 엔드포인트마다 남은 페이지(pageCount - 1)와 (빈 페이지 확인/첫 페이지 재조회) 2회를 합산
    requests.checkRemainingRequests(gov24Endpoints.length * (pageCount + 1));

    // 각 응답을 끝까지 수집해 서비스 ID로 원본을 찾을 수 있도록 준비
    const list = await this.collectEndpointRows(requests, 'serviceList', firstPages.serviceList, pageCount);
    const detail = await this.collectEndpointRows(requests, 'serviceDetail', firstPages.serviceDetail, pageCount);
    const conditions = await this.collectEndpointRows(requests, 'supportConditions', firstPages.supportConditions, pageCount);

    // 건수가 같아도 ID가 다를 수 있어 목록의 각 ID에 상세와 지원조건이 모두 있는지 확인
    const policies: Gov24RawPolicy[] = [];

    for (const [id, serviceList] of list) {
      const serviceDetail = detail.get(id);
      const supportConditions = conditions.get(id);
      if (!serviceDetail || !supportConditions) throw new Gov24Error({
        stage: 'COLLECTION_VALIDATION', reason: 'SERVICE_ID_SET_MISMATCH',
        endpoint: serviceDetail ? 'supportConditions' : 'serviceDetail',
      });
      policies.push({ serviceList, serviceDetail, supportConditions });
    }

    // 추가 요청 없이 결합을 마친 시점에도 수집 시간 한도를 확인한 뒤 저장 경로에 전달
    requests.checkDeadline();

    return policies;
  }

  /** 한 요청 경로의 전체 페이지를 검증하고 서비스 ID별 원본을 반환 */
  private async collectEndpointRows(
    requests: Gov24PageRequest,
    endpoint: Gov24Endpoint,
    first: Gov24PageResult,
    pageCount: number,
  ) {
    const total = first.page.totalCount;
    const rowsByServiceId = new Map<string, Gov24Row>();

    /** 페이지를 합치기 전에 이미 받은 서비스 ID가 있는지 검사 */
    const addRows = ({ page, attempts }: Gov24PageResult) => {
      for (const row of page.data) {
        const id = row['서비스ID'] as string;
        // 같은 엔드포인트에서 ID가 중복되면 발생 페이지를 기록하고 중단
        if (rowsByServiceId.has(id)) throw new Gov24Error({
          stage: 'COLLECTION_VALIDATION', reason: 'DUPLICATE_SERVICE_ID', endpoint, pageNum: page.page, attempts,
        });

        rowsByServiceId.set(id, row);
      }
    };

    // 전체 건수를 확인할 때 받은 첫 페이지를 재사용하고 두 번째 페이지부터 요청
    addRows(first);
    for (let pageNum = 2; pageNum <= pageCount; pageNum++) {
      addRows(await requests.fetchPageWithRetry(endpoint, pageNum, total));
    }

    // 마지막 페이지 바로 뒤가 비었는지 검증해 서버가 알린 전체 건수가 실제 응답과 맞는지 확인
    await requests.fetchPageWithRetry(endpoint, pageCount + 1, total);
    // 수집 도중 데이터가 바뀌면 페이지 경계가 밀릴 수 있어 처음 받았던 페이지를 한 번 더 대조
    const recheck = await requests.fetchPageWithRetry(endpoint, 1, total);
    if (pageFingerprint(endpoint, recheck.page) !== pageFingerprint(endpoint, first.page)) {
      throw new Gov24Error({
        stage: 'COLLECTION_VALIDATION', reason: 'FIRST_PAGE_CHANGED', endpoint, pageNum: 1, attempts: recheck.attempts,
      });
    }

    return rowsByServiceId;
  }
}
