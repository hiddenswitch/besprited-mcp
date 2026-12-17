import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Queue complete uploads in arrival order. Replacing a large checkpoint
// can block while the old file is reclaimed, even after staging finishes.
// Mount changes must drain the queue before changing the destination.
export class CheckpointWriter {
  private pending = Promise.resolve();

  async drain(): Promise<void> {
    let barrier;
    do {
      barrier = this.pending;
      await barrier;
    } while (barrier !== this.pending);
  }

  publish(
    destination: string,
    bytes: Buffer,
    current: () => boolean,
    committed: () => void
  ): Promise<boolean> {
    const result = this.pending.then(async () => {
      if (!current()) return false;
      const temp = destination + ".tmp." + randomBytes(12).toString("hex");
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      const file = await fs.promises.open(temp, "wx");
      let published = false;
      try {
        try {
          await file.writeFile(bytes);
        } finally {
          await file.close();
        }
        if (!current()) return false;
        await fs.promises.rename(temp, destination);
        published = true;
        committed();
        return true;
      } finally {
        if (!published) await fs.promises.rm(temp, { force: true });
      }
    });
    this.pending = result.then(() => {}, () => {});
    return result;
  }
}
