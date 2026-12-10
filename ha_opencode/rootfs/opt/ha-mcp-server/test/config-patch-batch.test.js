import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSafeConfigWriter } from "../lib/safe-config-store.js";
import { createConfigPatchBatch } from "../lib/config-patch-batch.js";

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const source = "value: before\n";
const candidate = "value: after\n";
const path = "backups/queue.json";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "safe-batch-"));
  roots.push(root);
  mkdirSync(join(root, "backups"));
  const entries = ["a.yaml", "b.yaml"].map(file_path => ({
    file_path, edits: [{ old_text: source, new_text: candidate }],
    expected_revision: hash(source), expected_candidate: hash(candidate),
  }));
  const queue = JSON.stringify(entries);
  const digest = hash(queue);
  writeFileSync(join(root, path), queue);
  for (const entry of entries) writeFileSync(join(root, entry.file_path), source);
  const calls = [];
  const apply = async entry => {
    calls.push(entry.file_path);
    const transaction = await createSafeConfigWriter({ root }).write({
      path: join(root, entry.file_path), expectedRevision: entry.expected_revision,
      content: candidate, validate: async () => true,
    });
    return transaction.status === "saved";
  };
  const batch = override => createConfigPatchBatch({ root, validate: async () => true, apply, ...override });
  return { root, digest, entries, calls, apply, batch };
}

it("checks the exact queue bytes and preflights drift before making any write", () => {
  const { root, digest, calls, batch } = fixture();
  const runner = batch();
  expect(() => runner.start("0".repeat(64), path)).toThrow("queue_digest_mismatch");
  writeFileSync(join(root, "b.yaml"), "value: drift\n");
  expect(() => runner.start(digest, path)).toThrow("source_drift");
  expect(calls).toEqual([]);
});

it("rechecks old receipts, completed files, original copies and journals without a batch run", async () => {
  const { root, digest, entries, calls, batch } = fixture();
  const runner = batch();
  expect(runner.start(digest, path).status).toBe("started");
  await expect.poll(() => runner.status(digest).status).toBe("complete");
  const checkpoint = join(root, ".opencode-config-batches", `${digest}.json`);
  const old = JSON.parse(readFileSync(checkpoint));
  delete old.queue_path;
  writeFileSync(checkpoint, JSON.stringify(old));
  expect(runner.status(digest).verification.status).toBe("queue_path_required");
  const recovery = join(root, ".opencode-safe-write-backups");
  for (let index = 0; index < 260; index++) {
    const name = `11111111-1111-4111-8111-${index.toString(16).padStart(12, "0")}.json`;
    writeFileSync(join(recovery, name), JSON.stringify({
      format: "ha-safe-write/v1", status: "saved", path: "unrelated.yaml",
    }), { mode: 0o600 });
  }
  const inventory = readdirSync(recovery);
  expect(inventory.length).toBeGreaterThan(256);
  expect(runner.status(digest, path).verification).toEqual({ status: "verified", completed: 2 });
  expect(readdirSync(recovery)).toEqual(inventory);
  const queue = join(root, path);
  const queueBytes = readFileSync(queue);
  writeFileSync(queue, Buffer.concat([queueBytes, Buffer.from("\n")]));
  expect(() => runner.status(digest, path)).toThrow("queue_digest_mismatch");
  expect(() => runner.start(hash(readFileSync(queue)), path)).toThrow("writer_inventory_needs_review");
  writeFileSync(queue, queueBytes);
  const target = join(root, entries[0].file_path);
  writeFileSync(target, source);
  expect(() => runner.status(digest, path)).toThrow("completed_entry_drift");
  writeFileSync(target, candidate);
  const backup = join(recovery, readdirSync(recovery).find(name => name.endsWith(".bak")));
  writeFileSync(backup, "changed");
  expect(() => runner.status(digest, path)).toThrow("invalid_writer_backup");
  writeFileSync(backup, source);
  rmSync(backup.replace(/\.bak$/, ".json"));
  expect(() => runner.status(digest, path)).toThrow("completed_entry_without_verified_recovery");
  expect(calls).toEqual(["a.yaml", "b.yaml"]);
});

it("locks out a second runner and records each validated write before the next", async () => {
  const { digest, calls, apply, batch } = fixture();
  let release;
  const pause = new Promise(resolve => { release = resolve; });
  const runner = batch({ apply: async entry => {
    if (entry.file_path === "a.yaml") await pause;
    else expect(runner.status(digest).completed).toBe(1);
    return apply(entry);
  } });
  try {
    expect(runner.start(digest, path).status).toBe("started");
    expect(() => batch().start(digest, path)).toThrow("batch_busy");
  }
  finally { release(); }
  await expect.poll(() => runner.status(digest).status).toBe("complete");
  expect(runner.start(digest, path).status).toBe("complete");
  expect(calls).toEqual(["a.yaml", "b.yaml"]);
});

it("recovers after process death following a saved transaction but before its checkpoint", async () => {
  const { root, digest, calls, batch } = fixture();
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createConfigPatchBatch } from ${JSON.stringify(new URL("../lib/config-patch-batch.js", import.meta.url).href)};
    import { createSafeConfigWriter } from ${JSON.stringify(new URL("../lib/safe-config-store.js", import.meta.url).href)};
    import { join } from "node:path";
    const [root, digest, queue, candidate] = process.argv.slice(1);
    createConfigPatchBatch({ root, apply: async entry => {
      const result = await createSafeConfigWriter({ root }).write({
        path: join(root, entry.file_path), expectedRevision: entry.expected_revision,
        content: candidate, validate: async () => true,
      });
      process.exit(result.status === "saved" ? 0 : 1);
    } }).start(digest, queue);
  `, root, digest, path, candidate], { timeout: 10000 });
  const restarted = batch();
  expect(restarted.status(digest).status).toBe("resume_required");
  const checkpoint = restarted.status(digest).checkpoint;
  expect(JSON.parse(readFileSync(checkpoint)).completed).toEqual([]);
  expect(readFileSync(join(root, "a.yaml"), "utf8")).toBe(candidate);
  restarted.start(digest, path);
  await expect.poll(() => restarted.status(digest).status).toBe("complete");
  expect(calls).toEqual(["b.yaml"]);
});

it("skips an earlier individual write with saved evidence, not an unexplained matching candidate", async () => {
  const { root, digest, entries, calls, apply, batch } = fixture();
  writeFileSync(join(root, "a.yaml"), candidate);
  expect(() => batch().start(digest, path)).toThrow("candidate_without_verified_recovery");
  writeFileSync(join(root, "a.yaml"), source);
  await apply(entries[0]);
  const runner = batch();
  runner.start(digest, path);
  await expect.poll(() => runner.status(digest).status).toBe("complete");
  expect(calls).toEqual(["a.yaml", "b.yaml"]);
});

it("stops on a retained writer lock rather than guessing or removing it", async () => {
  const { root, digest, calls, batch } = fixture();
  mkdirSync(join(root, ".opencode-safe-write.lock"));
  const runner = batch();
  runner.start(digest, path);
  await expect.poll(() => runner.status(digest).reason).toBe("writer_lock_needs_review");
  expect(calls).toEqual([]);
});
