import {
  Database,
  DatabaseConfiguration,
} from '@hocuspocus/extension-database';
import { Client, type ClientOptions } from '@elastic/elasticsearch';

export interface ElasticsearchConfiguration extends DatabaseConfiguration {
  elasticsearchOpts?: ClientOptions;
  dbIndex?: string;
  // A failed read refuses the connection (see `fetch`), so it is retried until
  // this limit, and requests still waiting then are aborted. Default: 10 seconds.
  // Another request is sent whenever 30% of it passes without an answer.
  // Keep it well below the 30 seconds (`messageReconnectTimeout`) after which a
  // Hocuspocus provider that hears nothing drops its connection and reconnects.
  fetchTimeoutMs?: number;
  // Wait between two tries. Default: 500 ms.
  fetchRetryDelayMs?: number;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Elasticsearch extends Database {
  db?: Client;
  dbIndex: string;

  configuration: ElasticsearchConfiguration = {
    fetch: async ({ documentName }) => {
      // console.log(`DB fetch ${documentName}`);
      const timeoutMs = this.configuration.fetchTimeoutMs ?? 10000;
      const retryDelayMs = this.configuration.fetchRetryDelayMs ?? 500;
      const deadline = Date.now() + timeoutMs;
      const resendMs = timeoutMs * 0.3;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const read = async () =>
        this.db?.get<{ ydoc?: string }>(
          { index: this.dbIndex, id: documentName },
          // Retries are done here, so the client must not add its own
          { signal: controller.signal, maxRetries: 0 }
        );
      try {
        for (;;) {
          let resendTimer: NodeJS.Timeout;
          try {
            // A request can hang for good, for example when its connection died,
            // so send another one when no answer comes. The earlier ones are kept
            // in case Elasticsearch is just slow: the first answer is used.
            const result = await new Promise<Awaited<ReturnType<typeof read>>>(
              (resolve, reject) => {
                let waiting = 0;
                const send = () => {
                  waiting += 1;
                  read().then(resolve, (e) => {
                    waiting -= 1;
                    // Another request may still be answered
                    if (waiting === 0 || e?.meta?.statusCode === 404) reject(e);
                  });
                };
                send();
                resendTimer = setInterval(() => {
                  console.warn(
                    `[db] no answer yet for ${documentName}, sending another read`
                  );
                  send();
                }, resendMs);
              }
            );
            const data = result?._source?.ydoc;
            if (!data) return null;

            return Buffer.from(data, 'base64');
          } catch (e) {
            // console.log(JSON.stringify(e));
            if (e?.meta?.statusCode === 404) return null;

            // Don't report a failed read as an empty document: the client would
            // edit the empty document, and storing it would erase the existing
            // content. Hocuspocus refuses the connection when this throws. Keep
            // trying until the limit first, so a short outage does not drop what
            // an open editor is typing.
            if (
              controller.signal.aborted ||
              Date.now() + retryDelayMs >= deadline
            ) {
              console.error(
                `[db] gave up reading ${documentName} (limit: ${timeoutMs} ms)`,
                e
              );
              throw e;
            }
            console.warn(
              `[db] read of ${documentName} failed, retrying`,
              e?.message ?? e
            );
          } finally {
            clearInterval(resendTimer);
          }
          await delay(retryDelayMs);
        }
      } finally {
        clearTimeout(timer);
        // Drop the requests that are still waiting
        controller.abort();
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
