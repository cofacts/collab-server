import {
  newHocuspocus,
  syncedNewHocuspocusProvider,
  delayForMs,
} from 'test/utils';
import { Snapshot, addVersion, getVersion, pushVersion } from '../snapshot';
import { Elasticsearch } from '../../hocuspocus-extension-elasticsearch/src/elasticsearch';
import { Client, type ClientOptions } from '@elastic/elasticsearch';
import { Document, type onDisconnectPayload } from '@hocuspocus/server';
import { type HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';

type Version = { createdAt: string; snapshot: string };
type YdocRecord = { ydoc: string; versions?: Version[] };

const createRecord = (doc: Y.Doc): YdocRecord => ({
  ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),
  versions: [
    {
      createdAt: '2020-01-01T00:00:00.000Z',
      snapshot: Buffer.from(Y.encodeSnapshot(Y.snapshot(doc))).toString(
        'base64'
      ),
    },
  ],
});

const type = (doc: Y.Doc, text: string) =>
  doc.getXmlFragment('prosemirror').push([new Y.XmlText(text)]);

const createDocWithText = (text: string) => {
  const doc = new Y.Doc({ gc: false });
  type(doc, text);
  return doc;
};

/** Renders a version from the stored ydoc, as the history on the website does */
const renderVersion = ({ ydoc }: YdocRecord, version: Version) => {
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, Buffer.from(ydoc, 'base64'));
  return Y.createDocFromSnapshot(
    doc,
    Y.decodeSnapshot(Buffer.from(version.snapshot, 'base64'))
  )
    .getXmlFragment('prosemirror')
    .toString();
};

describe('Snapshot extension', () => {
  const elasticsearchOpts: ClientOptions = {
    node: process.env.ELASTICSEARCH_URL,
  };
  const db = new Client(elasticsearchOpts);
  const index = 'ydocs';
  const id = 'snapshot-test';

  const saveRecord = (document: Partial<YdocRecord>) =>
    db.index({ index, id, document, refresh: true });
  const getRecord = async () =>
    (await db.get<YdocRecord>({ index, id }))._source;
  const removeRecord = () =>
    db.delete({ index, id, refresh: true }, { ignore: [404] });

  /** Starts a server that stores the ydoc 200 ms after the last edit */
  const startServer = () =>
    newHocuspocus({
      debounce: 200,
      extensions: [new Snapshot(), new Elasticsearch({ elasticsearchOpts })],
    });
  const close = (provider: HocuspocusProvider) => {
    provider.configuration.websocketProvider.disconnect();
    provider.disconnect();
  };

  /** For calling addVersion() when no store is pending */
  const createDisconnectData = (document: Document) =>
    ({
      instance: {
        debouncer: {
          isDebounced: () => false,
          isCurrentlyExecuting: () => false,
        },
      },
      document,
      documentName: id,
    } as unknown as onDisconnectPayload);

  beforeEach(removeRecord);

  afterEach(async () => {
    jest.restoreAllMocks();
    // server.destroy() does not resolve after cleanup functions such as onStoreDocument called
    // thus we should wait for these functions finished
    await delayForMs(1000);
    await removeRecord();
  });

  it('store snapshot', async () => {
    const documentName = 'hocuspocus-test';

    // create the ydoc for Snapshot extension to update
    await db?.index({
      index,
      id: documentName,
      document: {
        ydoc: 'mockydoc',
      },
    });
    const server = await newHocuspocus({
      yDocOptions: { gc: false, gcFilter: () => true },
      port: 0,
      extensions: [new Snapshot()],
    });

    // Note: newHocuspocusProvider's default is connected to 'hocuspocus-test'
    const provider = await syncedNewHocuspocusProvider(server);
    const ydoc = provider.document;
    // mock prosemirror input
    ydoc.getXmlFragment('prosemirror').insert(0, [new Y.XmlText('foo')]);
    close(provider);

    // wait for Snapshot.addVersion which is called when provider disconnected
    // server should destroy after Snapshot.addVersion finished
    await delayForMs(1000);

    await server.destroy();
    const result = await db?.get<YdocRecord>({
      index,
      id: documentName,
      _source_includes: ['versions'],
    });

    // snapshot binary is different every time, because ydoc has some random variable values such as clientId
    // we just check the snapshot size
    expect(result._source.versions[0].snapshot.length).toMatchInlineSnapshot(
      `12`
    );

    // Clean up test document to avoid polluting other test suites
    await db?.delete({ index, id: documentName });
  });

  it('stores both the ydoc and its first version when closed right after an edit', async () => {
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    type(provider.document, 'foo');
    await delayForMs(50);
    close(provider);
    await delayForMs(1000);
    await server.destroy();

    const record = await getRecord();
    expect(record.versions).toHaveLength(1);
    expect(renderVersion(record, record.versions[0])).toBe('foo');
  });

  it('saves a version when another program replaced the ydoc, and the edits here replace it again', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    const replacement = createRecord(createDocWithText('AI transcript'));
    await saveRecord(replacement);

    type(provider.document, 'foo');
    await delayForMs(50);
    close(provider);
    await delayForMs(1000);

    const record = await getRecord();
    expect(record.versions).toHaveLength(2);
    expect(record.versions[0]).toEqual(replacement.versions[0]);
    expect(renderVersion(record, record.versions[1])).toBe('foo');

    // The server is still running
    const nextProvider = await syncedNewHocuspocusProvider(server, {
      name: id,
    });
    expect(nextProvider.document.getXmlFragment('prosemirror').toString()).toBe(
      'foo'
    );
    close(nextProvider);
    await server.destroy();
  });

  it('saves a version when the edits that replaced the ydoc are stored already', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    await saveRecord(createRecord(createDocWithText('AI transcript')));

    type(provider.document, 'foo');
    await delayForMs(1000); // The ydoc is stored in the meantime
    close(provider);
    await delayForMs(1000);
    await server.destroy();

    const record = await getRecord();
    expect(record.versions).toHaveLength(2);
    expect(renderVersion(record, record.versions[1])).toBe('foo');
  });

  it('leaves a replaced ydoc alone when nothing was typed', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    // The website does this when the editor opens
    provider.document.getMap('users').set('user', 'mapping');
    await delayForMs(1000); // The ydoc is stored in the meantime
    expect((await getRecord()).ydoc).toBeTruthy();

    const replacement = createRecord(createDocWithText('AI transcript'));
    await saveRecord(replacement);
    close(provider);
    await delayForMs(1000);
    await server.destroy();

    expect(await getRecord()).toEqual(replacement);
  });

  it('does not bring back a record that was deleted while the editor was open', async () => {
    await saveRecord(createRecord(createDocWithText('to be deleted')));
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    await removeRecord();
    close(provider);
    await delayForMs(1000);
    await server.destroy();

    expect(await db.exists({ index, id })).toBe(false);
  });

  it('saves a readable version after a broken one, and stores the ydoc', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation();
    const server = await startServer();
    const provider = await syncedNewHocuspocusProvider(server, { name: id });
    const versions = [{ createdAt: '2020-01-01T00:00:00.000Z', snapshot: '' }];
    await saveRecord({ ydoc: '', versions });

    type(provider.document, 'foo');
    await delayForMs(50);
    close(provider);
    await delayForMs(1000);
    await server.destroy();

    expect(consoleError).toHaveBeenCalledWith('[snapshot]', expect.any(Error));
    const record = await getRecord();
    expect(record.versions).toHaveLength(2);
    expect(record.versions[0]).toEqual(versions[0]);
    expect(renderVersion(record, record.versions[1])).toBe('foo');
  });

  it('does not save a version whose edits are missing from the stored ydoc', async () => {
    jest.spyOn(console, 'error').mockImplementation();
    const document = new Document(id, { gc: false });
    const data = createDisconnectData(document);
    // Cannot be rendered from the document, so the stored ydoc is checked
    const { versions } = createRecord(createDocWithText('AI transcript'));

    const emptyYdoc = createRecord(document).ydoc;
    type(document, 'foo');
    await saveRecord({ ydoc: emptyYdoc, versions });
    await addVersion(data);
    expect((await getRecord()).versions).toEqual(versions);

    const { ydoc } = createRecord(document);
    type(document, 'bar');
    await saveRecord({ ydoc, versions });
    await addVersion(data);
    expect((await getRecord()).versions).toEqual(versions);

    // Saves the version once the edits are stored
    await saveRecord({ ydoc: createRecord(document).ydoc, versions });
    await addVersion(data);
    const record = await getRecord();
    expect(record.versions).toHaveLength(2);
    expect(renderVersion(record, record.versions[1])).toBe('foobar');
  });

  it('saves one version when people leave at the same time', async () => {
    const document = new Document(id, { gc: false });
    type(document, 'foo');
    await saveRecord({ ydoc: createRecord(document).ydoc });

    const data = createDisconnectData(document);
    await Promise.all([addVersion(data), addVersion(data)]);

    expect((await getRecord()).versions).toHaveLength(1);
  });

  it('loses neither the version nor the ydoc when both are saved at the same time', async () => {
    const document = new Document(id, { gc: false });
    const extension = new Elasticsearch({ elasticsearchOpts });
    await extension.onConfigure();
    await saveRecord({ ydoc: createRecord(document).ydoc });

    for (let i = 1; i <= 15; i += 1) {
      type(document, `edit ${i}`);
      const state = Buffer.from(Y.encodeStateAsUpdate(document));
      await Promise.all([
        pushVersion(
          document,
          new Date().toISOString(),
          Y.encodeSnapshot(Y.snapshot(document))
        ),
        extension.configuration.store({ documentName: id, state } as Parameters<
          typeof extension.configuration.store
        >[0]),
      ]);

      const record = await getRecord();
      expect(record.versions).toHaveLength(i);
      expect(record.ydoc).toBe(state.toString('base64'));
    }
  }, 20_000);

  it('does not report a failed read as having no versions', async () => {
    jest.spyOn(Client.prototype, 'get').mockRejectedValueOnce(
      Object.assign(new Error('Too Many Requests'), {
        meta: { statusCode: 429 },
      })
    );
    await expect(getVersion(new Document(id, { gc: false }))).rejects.toThrow(
      'Too Many Requests'
    );
  });
});
