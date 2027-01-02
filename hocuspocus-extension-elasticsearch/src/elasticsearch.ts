import {
  Database,
  DatabaseConfiguration,
} from '@hocuspocus/extension-database';
import { Client, type ClientOptions } from '@elastic/elasticsearch';

export interface ElasticsearchConfiguration extends DatabaseConfiguration {
  elasticsearchOpts?: ClientOptions;
  dbIndex?: string;
  // A failed read refuses the connection (see `fetch`). Retry a few times first,
  // so a short Elasticsearch hiccup does not drop the edits an open editor is
  // making. These bound the wait before the connection is refused.
  fetchRetries?: number;
  fetchRetryDelayMs?: number;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Elasticsearch extends Database {
  db?: Client;
  dbIndex: string;

  configuration: ElasticsearchConfiguration = {
    fetch: async ({ documentName }) => {
      // console.log(`DB fetch ${documentName}`);
      const retries = this.configuration.fetchRetries ?? 3;
      const retryDelayMs = this.configuration.fetchRetryDelayMs ?? 500;
      for (let attempt = 0; ; attempt += 1) {
        try {
          const result = await this.db?.get<{ ydoc?: string }>({
            index: this.dbIndex,
            id: documentName,
          });
          const data = result?._source?.ydoc;
          if (!data) return null;

          return Buffer.from(data, 'base64');
        } catch (e) {
          // console.log(JSON.stringify(e));
          if (e?.meta?.statusCode === 404) return null;

          // Don't report a failed read as an empty document: the client would
          // edit the empty document, and storing it would erase the existing
          // content. Hocuspocus refuses the connection when this throws. Give a
          // transient failure a few tries first, so a short outage does not drop
          // what an open editor is typing.
          if (attempt >= retries) {
            console.error('[db]', e);
            throw e;
          }
          console.warn(
            `[db] read of ${documentName} failed, retrying (${
              attempt + 1
            }/${retries})`,
            e?.message ?? e
          );
          await delay(retryDelayMs);
        }
      }
    },
    store: async ({ documentName, state }) => {
      // console.log(`DB store ${state}`)
      try {
        /* istanbul ignore next */
        await this.db?.update({
          index: this.dbIndex,
          id: documentName,
          // The Snapshot extension updates the same record
          retry_on_conflict: 3,
          doc: {
            // elasticsearch stores binary as a Base64 encoded string
            // https://www.elastic.co/guide/en/elasticsearch/reference/current/binary.html
            ydoc: state.toString('base64'),
          },
          upsert: {
            ydoc: state.toString('base64'),
          },
        });
      } catch (e) {
        console.error('[db]', e);
      }
    },
  };

  constructor(configuration?: Partial<ElasticsearchConfiguration>) {
    super({});
    this.configuration = {
      ...this.configuration,
      ...configuration,
    };
  }

  async onConfigure() {
    /* istanbul ignore next */
    const elasticsearchOpts = this.configuration.elasticsearchOpts || {
      node: 'http://localhost:62222',
    };
    this.db = new Client(elasticsearchOpts);

    this.dbIndex = this.configuration.dbIndex || 'ydocs';
  }
}
