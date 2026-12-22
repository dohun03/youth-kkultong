import 'reflect-metadata';
import { Body, Controller, Get, Module, Post, Req } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import request from 'supertest';
import { batchRejectSchema } from '@youth-kkultong/shared';
import { configureApplication } from '../../src/main';
import type { AdminRequest } from '../../src/modules/admin/guards/admin.guard';

const batchPaths = ['approve', 'reject', 'status'].map((action) => `/api/v1/admin/reviews/batch-${action}`);
const routes = batchPaths.map((path) => path.replace('/api/v1/', ''));
const normalPaths = ['/api/v1/policies/search', '/api/v1/admin/auth/login', '/api/v1/admin/auth/logout',
  '/api/v1/admin/reviews/00000000-0000-4000-8000-000000000001/approve'];

/** DB와 업무 처리 없이 운영 공통 설정 및 Express 라우터의 본문 수신 결과 확인 */
@Controller()
class BodyLimitController {
  /** 파싱이 끝난 본문의 크기와 관리자 본문 존재 표시 반환 */
  @Post([...routes, ...normalPaths.map((path) => path.replace('/api/v1/', ''))])
  receive(@Body() body: unknown, @Req() req: AdminRequest) {
    return { bytes: Buffer.byteLength(JSON.stringify(body)), hasJsonBody: req.hasJsonBody };
  }

  /** 같은 경로여도 GET에는 기본 크기 제한이 적용되는지 확인 */
  @Get(routes)
  read(@Body() body: unknown) { return { bytes: Buffer.byteLength(JSON.stringify(body)) }; }
}

/** 실제 NestJS와 Express 본문 파서만 준비하는 HTTP 통합 테스트 모듈 */
@Module({ controllers: [BodyLimitController] })
class BodyLimitModule {}

/** 한글 UTF-8과 ASCII 채움으로 지정한 바이트 길이의 정상 JSON 생성 */
function jsonBytes(size: number): string {
  const overhead = Buffer.byteLength('{"value":""}');
  const count = Math.floor((size - overhead) / 3);
  return JSON.stringify({ value: '가'.repeat(count) + 'a'.repeat(size - overhead - count * 3) });
}

describe('일괄 검수 요청 본문 한도 (T3-26)', () => {
  let app: INestApplication;
  beforeEach(async () => {
    app = await NestFactory.create(BodyLimitModule, { logger: false, bodyParser: false });
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
  });
  afterEach(async () => { await app?.close(); });

  /** Content-Length를 생략한 HTTP chunked 전송으로 실제 수신 크기 검사 */
  async function chunked(path: string, body: string): Promise<{ status: number; body: unknown }> {
    const address = app.getHttpServer().address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const pending = httpRequest({ hostname: '127.0.0.1', port: address.port, path, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      pending.on('error', reject);
      pending.setTimeout(5000, () => pending.destroy(new Error('본문 검증 요청 시간 초과')));
      const bytes = Buffer.from(body);
      for (let offset = 0; offset < bytes.length; offset += 4096) pending.write(bytes.subarray(offset, offset + 4096));
      pending.end();
    });
  }

  it.each(batchPaths)('%s는 16KiB 초과와 정확히 64KiB를 받고 1바이트 초과는 거부한다', async (path) => {
    for (const size of [16 * 1024 + 1, 64 * 1024]) {
      const body = jsonBytes(size);
      expect(Buffer.byteLength(body)).toBe(size);
      await request(app.getHttpServer()).post(path).type('json').send(body)
        .expect(201).expect({ bytes: size, hasJsonBody: true });
    }
    await request(app.getHttpServer()).post(path).type('json').send(jsonBytes(64 * 1024 + 1))
      .expect(413).expect({ code: 'PAYLOAD_TOO_LARGE', message: '요청 본문이 너무 큽니다.' });
  });

  it.each(batchPaths)('%s는 Content-Length 없이도 64KiB 경계를 실제 바이트로 검사한다', async (path) => {
    expect(await chunked(path, jsonBytes(64 * 1024))).toEqual({ status: 201, body: { bytes: 64 * 1024, hasJsonBody: true } });
    expect(await chunked(path, jsonBytes(64 * 1024 + 1))).toEqual({ status: 413,
      body: { code: 'PAYLOAD_TOO_LARGE', message: '요청 본문이 너무 큽니다.' } });
  });

  it.each(normalPaths)('%s의 기존 16KiB 경계를 유지한다', async (path) => {
    await request(app.getHttpServer()).post(path).type('json').send(jsonBytes(16 * 1024)).expect(201);
    await request(app.getHttpServer()).post(path).type('json').send(jsonBytes(16 * 1024 + 1)).expect(413);
    expect((await chunked(path, jsonBytes(16 * 1024 + 1))).status).toBe(413);
  });

  it.each(batchPaths)('%s는 대소문자, 단일 끝 슬래시와 query를 실제 라우터와 동일하게 처리한다', async (path) => {
    for (const variant of [path.toUpperCase(), `${path}/`, `${path.toUpperCase()}/?page=1`]) {
      await request(app.getHttpServer()).post(variant).type('json').send(jsonBytes(20 * 1024)).expect(201);
      await request(app.getHttpServer()).post(variant).type('json').send(jsonBytes(64 * 1024 + 1)).expect(413);
    }
  });

  it.each(['/api/v1/admin/reviews/batch-approve-extra', '/api/v1/admin/reviews/batch-status/extra',
    '/api/v1/admin/reviews/batch-reject//', '/api/v1/admin/reviews/batch-%61pprove',
    '/api/v1/admin//reviews/batch-approve', '/api/v1/other?next=/api/v1/admin/reviews/batch-approve'])
  ('유사 경로 %s는 실제 라우터에서 404이며 16KiB 제한을 유지한다', async (path) => {
    await request(app.getHttpServer()).post(path).type('json').send('{}').expect(404);
    await request(app.getHttpServer()).post(path).type('json').send(jsonBytes(16 * 1024 + 1)).expect(413);
  });

  it.each(batchPaths)('%s라도 GET은 16KiB 제한을 유지한다', async (path) => {
    await request(app.getHttpServer()).get(path).type('json').send(jsonBytes(16 * 1024)).expect(200);
    await request(app.getHttpServer()).get(path).type('json').send(jsonBytes(16 * 1024 + 1)).expect(413);
  });

  it.each(batchPaths)('%s의 압축, JSON 구문과 미디어 형식 오류를 기존 계약으로 거부한다', async (path) => {
    await request(app.getHttpServer()).post(path).type('form').send('value=test').expect(415);
    await request(app.getHttpServer()).post(path).type('json').send('{"value":').expect(400);
    const compressed = await request(app.getHttpServer()).post(path).type('json').set('Content-Encoding', 'gzip')
      .send(gzipSync(Buffer.from(jsonBytes(20 * 1024)))).expect(415);
    expect(compressed.body).toEqual({ code: 'UNSUPPORTED_MEDIA_TYPE', message: '지원하지 않는 본문 인코딩입니다.' });
    expect(compressed.headers['cache-control']).toBe('no-store');
    expect(compressed.headers['x-content-type-options']).toBe('nosniff');
  });

  it('유효한 일괄 거절 100건과 1000자 사유는 16KiB를 넘어도 수신된다', async () => {
    const body = batchRejectSchema.parse({ items: Array.from({ length: 100 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      contentHash: 'a'.repeat(64), baseContentHash: 'b'.repeat(64),
    })), reason: '가'.repeat(1000) });
    const size = Buffer.byteLength(JSON.stringify(body));
    expect(size).toBeGreaterThan(16 * 1024);
    expect(size).toBeLessThan(64 * 1024);
    await request(app.getHttpServer()).post(batchPaths[1]).send(body).expect(201).expect({ bytes: size, hasJsonBody: true });
  });

  it('두 파서 모두 빈 본문과 실제 빈 JSON 객체를 구분하는 표시를 유지한다', async () => {
    for (const path of [batchPaths[0], normalPaths[0]]) {
      await request(app.getHttpServer()).post(path).type('json').send('').expect(201).expect({ bytes: 2, hasJsonBody: false });
      await request(app.getHttpServer()).post(path).type('json').send('{}').expect(201).expect({ bytes: 2, hasJsonBody: true });
    }
  });
});
