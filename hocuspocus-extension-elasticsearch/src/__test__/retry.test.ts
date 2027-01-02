import { Elasticsearch } from '../elasticsearch';

// A read failure refuses the connection (see elasticsearch.ts `fetch`), which
// drops what an open editor is typing. These cover the bounded retry that gives
// a short Elasticsearch outage a chance to recover before the connection is
// refused. No Elasticsearch is needed: `db.get` is mocked.

function makeExtension() {
  const extension = new Elasticsearch({
    elasticsearchOpts: { node: 'http://localhost:62223' },
    fetchRetries: 3,
    fetchRetryDelayMs: 0,
  });
  // Sets this.db (the client never connects: get is mocked in each test)
  extension.onConfigure();
  return extension;
}

const serviceUnavailable = () =>
  Object.assign(new Error('Service Unavailable'), {
    meta: { statusCode: 503 },
  });

const fetchDoc = (extension: Elasticsearch) =>
  (
    extension.configuration as unknown as {
      fetch: (data: { documentName: string }) => Promise<Buffer | null>;
    }
  ).fetch({ documentName: 'doc-1' });

let warn: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation();
  error = jest.spyOn(console, 'error').mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

it('returns the stored ydoc once a failing read recovers', async () => {
  const extension = makeExtension();
  const get = jest
    .spyOn(extension.db, 'get')
    .mockRejectedValueOnce(serviceUnavailable())
    .mockRejectedValueOnce(serviceUnavailable())
    .mockResolvedValue({
      _source: { ydoc: Buffer.from('hello').toString('base64') },
    } as never);

  const result = await fetchDoc(extension);

  expect(result?.toString()).toBe('hello');
  expect(get).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(error).not.toHaveBeenCalled();
});

it('refuses the connection after the retries are used up', async () => {
  const extension = makeExtension();
  const readError = serviceUnavailable();
  const get = jest.spyOn(extension.db, 'get').mockRejectedValue(readError);

  await expect(fetchDoc(extension)).rejects.toBe(readError);

  // one first try plus three retries
  expect(get).toHaveBeenCalledTimes(4);
  expect(error).toHaveBeenCalledWith('[db]', readError);
});

it('treats a missing document as empty without retrying', async () => {
  const extension = makeExtension();
  const notFound = Object.assign(new Error('not found'), {
    meta: { statusCode: 404 },
  });
  const get = jest.spyOn(extension.db, 'get').mockRejectedValue(notFound);

  await expect(fetchDoc(extension)).resolves.toBeNull();

  expect(get).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});
