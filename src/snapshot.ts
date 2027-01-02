import { Extension, onDisconnectPayload, Document } from '@hocuspocus/server';
import * as Y from 'yjs';
import { Client, type ClientOptions } from '@elastic/elasticsearch';
import 'dotenv/config';

export class Snapshot implements Extension {
  async onDisconnect(data: onDisconnectPayload) {
    // Hocuspocus stores the ydoc after this hook, so wait for the version to be
    // written. Otherwise the two updates conflict and one of them is lost.
    try {
      await addVersion(data);
    } catch (e) {
      console.error('[snapshot]', e);
    }
  }
}

const elasticsearchOpts: ClientOptions = {
  node: process.env.ELASTICSEARCH_URL,
};

const db = new Client(elasticsearchOpts);

/**
 * Add a snapshot for current doc
 * ref: https://github.com/yjs/yjs-demos/blob/d8e33e619d6f2da0fae0c6a361286e6901635a9b/prosemirror-versions/prosemirror-versions.js#L26
 */
export const addVersion = async (data: onDisconnectPayload) => {
  const doc = data.document;
  const versions: { createdAt: string; snapshot: string }[] = await getVersion(
    doc
  );
  console.log(versions);
  const prevVersion: {
    createdAt: string;
    snapshot: string;
  } = versions.length === 0 ? null : versions[versions.length - 1];
  console.log(prevVersion);
  const snapshot = Y.snapshot(doc);

  let hasChanged: boolean;
  try {
    const prevSnapshot =
      prevVersion === null
        ? Y.emptySnapshot
        : Y.decodeSnapshot(Buffer.from(prevVersion.snapshot, 'base64'));
    hasChanged = !equalSnapshots(doc, prevSnapshot, snapshot);
  } catch (e) {
    // The last version is broken, or can't be rendered from this document because
    // another program replaced the stored ydoc while the editor was open. Save a
    // version only if this document is the one that is stored, or is about to be.
    // Otherwise the version could not be rendered from the stored ydoc.
    console.error('[snapshot]', e);
    hasChanged = await isStored(data, snapshot);
  }

  if (hasChanged) {
    await pushVersion(
      doc,
      new Date().toISOString(),
      Y.encodeSnapshot(snapshot),
      hasPendingStore(data)
    );
  }
};

/** @returns whether Hocuspocus is storing the document, or is about to */
const hasPendingStore = ({ instance, documentName }: onDisconnectPayload) => {
  const storeId = `onStoreDocument-${documentName}`;
  return (
    instance.debouncer.isDebounced(storeId) ||
    instance.debouncer.isCurrentlyExecuting(storeId)
  );
};

/**
 * @returns whether the stored ydoc is the document in memory, or will be as soon
 *   as the pending store is done
 */
const isStored = async (data: onDisconnectPayload, snapshot: Y.Snapshot) => {
  if (hasPendingStore(data)) return true;

  const { _source } = await db.get<{ ydoc: string }>({
    index: 'ydocs',
    id: data.documentName,
    _source_includes: ['ydoc'],
  });
  const storedDoc = new Y.Doc({ gc: false });
  Y.applyUpdate(storedDoc, Buffer.from(_source.ydoc, 'base64'));

  // Neither may have edits that the other doesn't
  return Y.equalSnapshots(Y.snapshot(storedDoc), snapshot);
};

export const equalSnapshots = (
  doc: Y.Doc,
  snap1: Y.Snapshot,
  snap2: Y.Snapshot
) => {
  const doc1 = Y.createDocFromSnapshot(doc, snap1);
  const doc2 = Y.createDocFromSnapshot(doc, snap2);

  return (
    doc1.getXmlFragment('prosemirror').toString() ===
    doc2.getXmlFragment('prosemirror').toString()
  );
};

export const getVersion = async (
  doc: Document
): Promise<{ createdAt: string; snapshot: string }[]> => {
  try {
    // const db = new elasticsearch.Client(elasticsearchOpts);
    const result = await db?.get<{
      versions?: { createdAt: string; snapshot: string }[];
    }>({
      index: 'ydocs',
      id: doc.name,
      _source_includes: ['versions'],
    });

    return result?._source?.versions || [];
  } catch (e) {
    if (e?.meta?.statusCode === 404) return [];

    // Don't report a failed read as "no versions": everything in the document
    // would count as new.
    throw e;
  }
};

export const pushVersion = async (
  doc: Document,
  createdAt: string,
  snapshot: Uint8Array,
  createIfMissing = false
) => {
  try {
    const s = Buffer.from(snapshot).toString('base64');

    const version: { createdAt: string; snapshot: string } = {
      createdAt,
      snapshot: s,
    };
    await db.update({
      index: 'ydocs',
      id: doc.name,
      // The ydoc is stored in the same record
      retry_on_conflict: 3,
      script: {
        source: `
            if(ctx._source.versions == null) {
              ctx._source.versions = [];
            }
            // People who leave together would each add the same version
            int count = ctx._source.versions.size();
            if(
              count > 0 &&
              ctx._source.versions[count - 1].snapshot == params.version.snapshot
            ) {
              ctx.op = 'none';
            } else {
              ctx._source.versions.add(params.version);
            }
          `,
        params: {
          // elasticsearch stores binary as a Base64 encoded string
          // https://www.elastic.co/guide/en/elasticsearch/reference/current/binary.html
          version,
        },
        lang: 'painless',
      },
      // The first version is written before the ydoc is. If nothing is about to
      // be stored, the record was deleted on purpose and must stay deleted.
      ...(createIfMissing && {
        upsert: {
          ydoc: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'),
          versions: [version],
        },
      }),
      refresh: true,
    });
  } catch (e) {
    /* istanbul ignore next */
    if (!e?.meta) {
      console.error('[snapshot]', e);
    } else if (e.meta.statusCode !== 404) {
      console.error('[snapshot]', JSON.stringify(e));
    }
  }
};
