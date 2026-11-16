import fs from "node:fs";
import path from "node:path";

/**
 * Atomic JSON state journal for Lightoom MCP batch workflows.
 * Persisted before/after every mutating step so interrupted or timed-out runs
 * can reconcile live catalog/disk state instead of blindly replaying writes.
 */
export class StateJournal {
  constructor(journalPath, initialHeader = {}) {
    this.journalPath = path.resolve(journalPath);
    fs.mkdirSync(path.dirname(this.journalPath), { recursive: true });
    if (fs.existsSync(this.journalPath)) {
      this.data = JSON.parse(fs.readFileSync(this.journalPath, "utf8"));
    } else {
      this.data = {
        schema: "lightroom-capability-journal/v1",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        ...initialHeader,
        batches: {},
        photos: {},
        events: [],
      };
      this.save();
    }
  }

  save() {
    this.data.updated_at = new Date().toISOString();
    const tmpPath = `${this.journalPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), "utf8");
    fs.renameSync(tmpPath, this.journalPath);
  }

  recordEvent(type, payload = {}) {
    this.data.events.push({
      at: new Date().toISOString(),
      type,
      ...payload,
    });
    this.save();
  }

  upsertBatch(batchKey, patch) {
    const prev = this.data.batches[batchKey] ?? {};
    this.data.batches[batchKey] = {
      ...prev,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.save();
    return this.data.batches[batchKey];
  }

  upsertPhoto(photoKey, patch) {
    const prev = this.data.photos[photoKey] ?? {};
    this.data.photos[photoKey] = {
      ...prev,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.save();
    return this.data.photos[photoKey];
  }

  getBatch(batchKey) {
    return this.data.batches[batchKey] ?? null;
  }

  findTimedOutBatches() {
    return Object.entries(this.data.batches)
      .filter(([, b]) => b.status === "in_flight" || b.status === "timed_out" || b.status === "partial")
      .map(([key, b]) => ({ key, ...b }));
  }
}
