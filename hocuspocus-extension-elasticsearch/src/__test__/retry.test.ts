import http from 'http';
import { type AddressInfo } from 'net';
import { Elasticsearch } from '../elasticsearch';

// A read failure refuses the connection (see elasticsearch.ts `fetch`), which
// drops what an open editor is typing. These cover the retries that give a short
// Elasticsearch outage a chance to recover, and the time limit on them. No
// Elasticsearch is needed: a local HTTP server stands in for it.

const TIMEOUT_MS = 1000;
// Generous, for busy machines, but far below the client's own 30 second timeout
const MAX_ELAPSED_MS = 4000;
const RETRY_DELAY_MS = 50;

type Reply = { status: number; body?: unknown; delayMs?: number } | 'hang';

const found = {
  status: 200,
  body: {
    found: true,
    _source: { ydoc: Buffer.from('hello').toString('base64') },
  },
};

let reply: () => Reply;
let requestCount: number;
let abortedCount: number;
let server: http.Server;
let extension: Elasticsearch;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;
const onUnhandledRejection = jest.fn();

beforeEach(async () => {
  requestCount = 0;
  abortedCount = 0;
  warn = jest.spyOn(console, 'warn').mockImplementation();
  error = jest.spyOn(console, 'error').mockImplementation();
  onUnhandledRejection.mockClear();
  process.on('unhandledRejection', onUnhandledRejection);

  server = http.createServer((req, res) => {
    requestCount += 1;
    res.on('close', () => {
      if (!res.writableEnded) abortedCount += 1;
    });
    const current = reply();
    if (current === 'hang') return;
    setTimeout(() => {
      res.writeHead(current.status, {
        'X-Elastic-Product': 'Elasticsearch',
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify(current.body ?? {}));
    }, current.delayMs ?? 0);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const { port } = server.address() as AddressInfo;
  extension = new Elasticsearch({
    elasticsearchOpts: { node: `http://127.0.0.1:${port}` },
    fetchTimeoutMs: TIMEOUT_MS,
    fetchRetryDelayMs: RETRY_DELAY_MS,
  });
  await extension.onConfigure();
});

afterEach(async () => {
  await extension.db.close();
  await new Promise((resolve) => server.close(resolve));
  process.off('unhandledRejection', onUnhandledRejection);
  jest.restoreAllMocks();
});

const fetchDoc = () =>
  (
    extension.configuration as unknown as {
      fetch: (data: { documentName: string }) => Promise<Buffer | null>;
    }
  ).fetch({ documentName: 'doc-1' });

/** Resolves with the rejection and the time it took */
const fetchFailure = async () => {
  const start = Date.now();
  const failure = await fetchDoc().then(
    (result) => {
      throw new Error(`Expected a rejection, got ${result}`);
    },
    (e) => e
  );
  return { failure, elapsedMs: Date.now() - start };
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it('returns the stored ydoc when Elasticsearch recovers within the limit', async () => {
  extension.configuration.fetchTimeoutMs = MAX_ELAPSED_MS;
  // More failures than the three retries the Elasticsearch client has by default
  reply = () => (requestCount <= 5 ? { status: 503 } : found);

  const result = await fetchDoc();

  expect(result?.toString()).toBe('hello');
  expect(requestCount).toBe(6);
  expect(warn).toHaveBeenCalledTimes(5);
  expect(error).not.toHaveBeenCalled();
});

it('refuses at the limit when every read fails at once', async () => {
  reply = () => ({ status: 503 });

  const { failure, elapsedMs } = await fetchFailure();

  expect(requestCount).toBeGreaterThan(1);
  expect(elapsedMs).toBeGreaterThan(TIMEOUT_MS / 2);
  expect(elapsedMs).toBeLessThan(MAX_ELAPSED_MS);
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining('[db] gave up reading doc-1'),
    failure
  );

  // No more tries after the refusal. The server may see the last one, aborted at
  // the limit, slightly later, so let it arrive first.
  await wait(RETRY_DELAY_MS * 2);
  const countAtRefusal = requestCount;
  await wait(RETRY_DELAY_MS * 4);
  expect(requestCount).toBe(countAtRefusal);
  expect(onUnhandledRejection).not.toHaveBeenCalled();
});

it('sends another read when one hangs, and returns the stored ydoc', async () => {
  extension.configuration.fetchTimeoutMs = MAX_ELAPSED_MS;
  // Every request that arrives before the first resend hangs
  reply = () => (warn.mock.calls.length === 0 ? 'hang' : found);

  const result = await fetchDoc();

  expect(result?.toString()).toBe('hello');
  expect(error).not.toHaveBeenCalled();

  // The hanging request is not left open
  await wait(RETRY_DELAY_MS * 3);
  expect(abortedCount).toBe(1);
  expect(onUnhandledRejection).not.toHaveBeenCalled();
});

it('keeps waiting for a slow read after sending another one', async () => {
  extension.configuration.fetchTimeoutMs = MAX_ELAPSED_MS;
  // Only the first request is answered, and only after another one was sent
  reply = () =>
    requestCount === 1 ? { ...found, delayMs: MAX_ELAPSED_MS / 2 } : 'hang';

  const result = await fetchDoc();

  expect(result?.toString()).toBe('hello');
  expect(warn).toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it('keeps waiting for a slow read when another one fails', async () => {
  extension.configuration.fetchTimeoutMs = MAX_ELAPSED_MS;
  reply = () =>
    requestCount === 1
      ? { ...found, delayMs: MAX_ELAPSED_MS / 2 }
      : { status: 429 };

  const result = await fetchDoc();

  expect(result?.toString()).toBe('hello');
  expect(requestCount).toBeGreaterThan(1);
  expect(error).not.toHaveBeenCalled();
});

it('aborts a hanging read and refuses at the limit', async () => {
  reply = () => 'hang';

  const { failure, elapsedMs } = await fetchFailure();

  expect(failure.name).toBe('RequestAbortedError');
  expect(elapsedMs).toBeGreaterThan(TIMEOUT_MS / 2);
  expect(elapsedMs).toBeLessThan(MAX_ELAPSED_MS);
  expect(error).toHaveBeenCalledTimes(1);

  await wait(RETRY_DELAY_MS * 3);
  // Nothing is left open, and no more requests are sent
  const countAfterRefusal = requestCount;
  expect(countAfterRefusal).toBeGreaterThan(0);
  expect(abortedCount).toBe(countAfterRefusal);
  await wait(TIMEOUT_MS / 2);
  expect(requestCount).toBe(countAfterRefusal);
  expect(onUnhandledRejection).not.toHaveBeenCalled();
});

it('treats a missing document as empty without retrying', async () => {
  reply = () => ({ status: 404, body: { found: false } });

  await expect(fetchDoc()).resolves.toBeNull();

  expect(requestCount).toBe(1);
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});
