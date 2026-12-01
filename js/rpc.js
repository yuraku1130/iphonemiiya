export class WorkerRPC {
  constructor() {
    this.worker = new Worker(new URL("./worker.js", import.meta.url), {
      type: "module",
    });
    this.pending = new Map();
    this.next = 0;
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      if (!p) return;
      if ("progress" in data) {
        p.progress?.(data.progress);
        return;
      }
      this.pending.delete(data.id);
      if (data.error) {
        const e = Error(data.error.message);
        e.name = data.error.name;
        p.reject(e);
      } else p.resolve(data.result);
    };
    this.worker.onerror = (e) => {
      for (const p of this.pending.values())
        p.reject(Error(e.message || "Workerが停止しました"));
      this.pending.clear();
    };
  }
  call(type, data = {}, progress) {
    const id = ++this.next;
    const promise = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, progress });
      this.worker.postMessage({ id, type, ...data });
    });
    promise.id = id;
    return promise;
  }
  cancel(id) {
    this.worker.postMessage({ type: "cancel", target: id });
  }
  terminate() {
    this.worker.terminate();
    for (const p of this.pending.values())
      p.reject(Error("処理を終了しました"));
    this.pending.clear();
  }
}
