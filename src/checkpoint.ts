import type { BespritedSaveEvent } from "./browser";

// Embedded in the managed host and the benchmark. Keep this function
// self-contained. The managed host owns each transferred save buffer.
export function createCheckpointUploader() {
  const post = async (url: string, key: string, event: BespritedSaveEvent) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "X-Besprited-Mount": key, "X-Besprited-Kind": event.kind },
      body: new Blob([event.bytes], { type: "application/octet-stream" }),
      signal: AbortSignal.timeout(55_000),
    });
    if (!response.ok) throw new Error("Checkpoint failed (" + response.status + ")");
    return await response.json() as { revision: number };
  };

  const url = new URL("/__checkpoint", location.origin).href;
  let worker: Worker | undefined;
  let sequence = 0;
  const pending = new Map<number, {
    resolve: (value: { revision: number }) => void;
    reject: (error: Error) => void;
  }>();

  function start() {
    const source = "const post = " + post.toString() + `;
      self.onmessage = async ({ data: { id, url, key, event } }) => {
        try {
          self.postMessage({ id, result: await post(url, key, event) });
        } catch (error) {
          self.postMessage({ id, error: String(error) });
        }
      };`;
    const script = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      const uploader = new Worker(script, { name: "besprited-checkpoint" });
      uploader.onmessage = ({ data }) => {
        const task = pending.get(data.id);
        if (!task) return;
        pending.delete(data.id);
        if (data.error) task.reject(new Error(data.error));
        else task.resolve(data.result);
      };
      uploader.onerror = uploader.onmessageerror = () => {
        if (worker !== uploader) return;
        uploader.terminate();
        worker = undefined;
        // An upload may already have reached disk. Never replay it.
        for (const task of pending.values()) task.reject(new Error("Checkpoint worker failed"));
        pending.clear();
      };
      return uploader;
    } finally {
      URL.revokeObjectURL(script);
    }
  }

  return (key: string, event: BespritedSaveEvent): Promise<{ revision: number }> => {
    if (!worker) {
      if (event.bytes.byteLength < 262144) return post(url, key, event);
      try {
        worker = start();
      } catch {
        return post(url, key, event);
      }
    }
    const target = worker;
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        target.postMessage({ id, url, key, event }, [event.bytes]);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  };
}
