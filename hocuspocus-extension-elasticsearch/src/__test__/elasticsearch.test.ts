import {
  newHocuspocus,
  newHocuspocusProvider,
  syncedNewHocuspocusProvider,
  delayForMs,
} from 'test/utils';
import { Elasticsearch } from '../elasticsearch';
import { Client, type ClientOptions } from '@elastic/elasticsearch';
import { type HocuspocusProvider } from '@hocuspocus/provider';

describe('elasticsearch extension', () => {
  const elasticsearchOpts: ClientOptions = {
    node: process.env.ELASTICSEARCH_URL,
  };
  afterEach(async () => {
    // server.destroy() does not resolve after cleanup functions such as onStoreDocument called
    // thus we should wait for these functions finished
    await delayForMs(1000);
  });

  it('return default ydoc when fetched documentName does not exist', async () => {
    const server = await newHocuspocus({
      yDocOptions: { gc: false, gcFilter: () => true },
      port: 0,
      extensions: [
        new Elasticsearch({
          elasticsearchOpts,
        }),
      ],
    });

    const provider = await syncedNewHocuspocusProvider(server);
    expect(provider.document.share.size).toBe(0);
    provider.configuration.websocketProvider.disconnect();
    provider.disconnect();

    await server.destroy();
  });

  it('return fetched ydoc', async () => {
    const textName = 'test_name';
    const server = await newHocuspocus({
      yDocOptions: { gc: false, gcFilter: () => true },
      port: 0,
      extensions: [
        new Elasticsearch({
          elasticsearchOpts,
        }),
      ],
    });
    const provider1 = await syncedNewHocuspocusProvider(server);
    const ydoc = provider1.document;
    ydoc.getText(textName).insert(0, 'foo');
    provider1.configuration.websocketProvider.disconnect();
    provider1.disconnect();

    const provider2 = await syncedNewHocuspocusProvider(server);
    expect(provider2.document.getText(textName)).toMatchInlineSnapshot(`"foo"`);
    provider2.configuration.websocketProvider.disconnect();
    provider2.disconnect();

    await server.destroy();
  });

  it('refuses the connection and keeps the stored ydoc when reading fails', async () => {
    const documentName = 'read-failure-test';
    const db = new Client(elasticsearchOpts);
    await db.index({
      index: 'ydocs',
      id: documentName,
      document: { ydoc: 'stored-ydoc' },
      refresh: true,
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation();

    const extension = new Elasticsearch({
      elasticsearchOpts,
      fetchTimeoutMs: 300,
      fetchRetryDelayMs: 100,
    });
    const server = await newHocuspocus({ extensions: [extension] });
    const readError = Object.assign(new Error('Service Unavailable'), {
      meta: { statusCode: 503 },
    });
    jest.spyOn(extension.db, 'get').mockRejectedValue(readError);

    const onSynced = jest.fn();
    const provider = await new Promise<HocuspocusProvider>((resolve) => {
      const provider = newHocuspocusProvider(server, {
        name: documentName,
        onSynced: () => {
          onSynced();
          resolve(provider);
        },
        onAuthenticationFailed: () => resolve(provider),
      });
      // rumors-site writes to the ydoc as soon as the editor opens
      provider.document.getMap('users').set('user', 'mapping');
    });
    provider.configuration.websocketProvider.disconnect();
    provider.disconnect();
    await delayForMs(1000);
    await server.destroy();
    const loggedErrors = [...consoleError.mock.calls];
    consoleError.mockRestore();

    const { _source } = await db.get<{ ydoc: string }>({
      index: 'ydocs',
      id: documentName,
    });
    expect(_source.ydoc).toBe('stored-ydoc');
    expect(onSynced).not.toHaveBeenCalled();
    expect(loggedErrors).toContainEqual([
      expect.stringContaining('[db] gave up reading'),
      readError,
    ]);

    await db.delete({ index: 'ydocs', id: documentName });
  });
});
