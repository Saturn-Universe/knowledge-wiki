import { Worker, parentPort, workerData } from 'node:worker_threads';
import { Wiki, errorOutcome, toolSpecs } from './tools.js';
import type { ToolName } from './tools.js';

type Task = {
  name: ToolName;
  wikiRoot?: string;
  input: unknown;
  document?: { sha256: string; bytes: Uint8Array };
  traced?: string[];
  reportCounts?: boolean;
  cancelled: Int32Array;
};
type Reply = { data: unknown; engine?: string; counts?: { published_pages: number; pending_staging: number } } | { failure: ReturnType<typeof errorOutcome> };

const marker = 'saturn-knowledge-wiki/v1';
export const servingWiki = parentPort !== null && workerData?.kind === marker;
if (servingWiki) {
  let engine: string | undefined;
  let cancelled: Int32Array;
  function check() {
    if (Atomics.load(cancelled, 0)) throw new DOMException('Cancelled', 'AbortError');
  }
  let wiki = new Wiki(workerData.root, workerData.config, { onEngine: value => { engine = value; } });
  // A synchronous scan cannot process an abort message. Check the shared flag before
  // entering a write transaction and at each yield, never interrupt journal replay.
  wiki.store.beforeWrite = check;
  parentPort!.on('message', async (task: Task) => {
    cancelled = task.cancelled;
    engine = undefined;
    try {
      if (task.wikiRoot && task.wikiRoot !== wiki.store.root) {
        wiki = new Wiki(workerData.root, { ...workerData.config, wikiRoot: task.wikiRoot }, { onEngine: value => { engine = value; } });
        wiki.store.beforeWrite = check;
      }
      const data = await wiki.run(task.name, task.input, { throwIfAborted: check }, task.traced, task.document);
      if (toolSpecs[task.name].effects === 'read') check();
      let counts;
      if (task.reportCounts) {
        try {
          counts = {
            published_pages: wiki.store.pageFiles('wiki').length,
            pending_staging: wiki.store.pageFiles('staging').length,
          };
        } catch { /* Diagnostics must not turn a committed write into a failure. */ }
      }
      parentPort!.postMessage({ data, engine, counts });
    } catch (error) {
      let pending = false;
      if (toolSpecs[task.name].effects !== 'read') {
        try { pending = wiki.store.pending(); } catch { pending = true; }
      }
      parentPort!.postMessage({ failure: errorOutcome(error, pending) });
    }
  });
}

// One lazy lane per registrar limits memory and preserves write order. Idle plugins
// release their isolate, and disposal drains any journal transaction already started.
export function wikiExecutor(root: string, config: unknown) {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let tail = Promise.resolve();
  let closed = false;

  async function execute(task: Omit<Task, 'cancelled'>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (closed) throw new Error('Wiki disposed');
    clearTimeout(idle);
    if (!worker) {
      const entry = import.meta.url.endsWith('.ts') ? new URL('../index.mjs', import.meta.url) : new URL(import.meta.url);
      const instance = new Worker(entry, { workerData: { kind: marker, root, config }, execArgv: [] });
      worker = instance;
      const detach = () => { if (worker === instance) worker = undefined; };
      instance.once('exit', detach);
      instance.once('error', detach);
    }
    const active = worker;
    active.ref();
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const abort = () => { Atomics.store(cancelled, 0, 1); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<Reply>((resolve, reject) => {
        const cleanup = () => {
          active.off('message', done);
          active.off('error', failed);
          active.off('exit', failed);
        };
        const failed = () => {
          cleanup();
          // A crashed writer might already have reached a durable commit. Never retry it blindly.
          resolve({ failure: errorOutcome(new Error(), toolSpecs[task.name].effects !== 'read') });
        };
        const done = (reply: Reply) => { cleanup(); resolve(reply); };
        active.once('message', done);
        active.once('error', failed);
        active.once('exit', failed);
        try { active.postMessage({ ...task, cancelled }); }
        catch (error) { cleanup(); reject(error); }
      });
    } finally {
      signal.removeEventListener('abort', abort);
      idle = setTimeout(() => {
        if (worker !== active) return;
        worker = undefined;
        void active.terminate();
      }, 2000);
      idle.unref();
      active.unref();
    }
  }
  return {
    run(task: Omit<Task, 'cancelled'>, signal: AbortSignal) {
      // Queued tools can be cancelled immediately. Once dispatched, wait for the
      // worker's definitive outcome so cancellation cannot mask a committed write.
      return new Promise<Reply>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
        tail = tail.then(async () => {
          signal.removeEventListener('abort', abort);
          if (signal.aborted) return;
          try { resolve(await execute(task, signal)); }
          catch (error) { reject(error); }
        });
      });
    },
    async dispose() {
      closed = true;
      await tail;
      clearTimeout(idle);
      await worker?.terminate();
      worker = undefined;
    },
  };
}
