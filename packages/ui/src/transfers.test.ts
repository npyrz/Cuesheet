import { describe, expect, it } from "vitest";
import type { TransferRecord } from "@cuesheet/core";
import { describeSkips, jobLine, transferHeadline } from "./transfers.js";

const base: TransferRecord = {
  id: "00000000-0000-0000-0000-000000000000",
  projectId: "p",
  chatId: "c",
  folder: "/rec/session-01",
  destination: { id: "d", name: "Desktop" },
  batchId: "b".repeat(32),
  manifest: {
    version: 1,
    name: "session-01",
    files: [
      { path: "a.wav", size: 2048, sha256: "a".repeat(64) },
      { path: "b.wav", size: 2048, sha256: "b".repeat(64) },
    ],
  },
  skipped: [],
  status: "sending",
  attempts: 1,
  progress: { files: 1, bytes: 2048 },
  createdAt: "2026-12-09T00:00:00Z",
  updatedAt: "2026-12-09T00:00:00Z",
};

describe("transfer wording", () => {
  it("counts what was left behind by reason", () => {
    expect(
      describeSkips([
        { path: "x", reason: "settling" },
        { path: "y", reason: "settling" },
        { path: "z", reason: "temporary" },
      ]),
    ).toBe("2 still settling, 1 temporary");
    expect(describeSkips([])).toBe("");
  });
  it("reads a record at each status", () => {
    expect(transferHeadline(base)).toBe(
      "session-01 → Desktop: sending 1/2 files (2 KB of 4 KB)",
    );
    expect(
      transferHeadline({
        ...base,
        status: "verified",
        receipt: {
          batchId: base.batchId,
          folder: "D:\\Inbox\\session-01",
          files: 2,
          bytes: 4096,
          placed: 1,
          alreadyPresent: 1,
          committedAt: "2026-12-09T00:00:01Z",
        },
      }),
    ).toBe(
      "session-01 → Desktop: 2 files verified (4 KB; 1 copied, 1 already there)",
    );
    expect(transferHeadline({ ...base, status: "failed", attempts: 2 })).toBe(
      "session-01 → Desktop: failed after 2 attempts",
    );
  });
  it("says where a job stands", () => {
    expect(jobLine({ name: "coverage", status: "queued" })).toBe(
      "coverage: queued on the destination's availability",
    );
    expect(jobLine({ name: "coverage", status: "failed", exitCode: 2 })).toBe(
      "coverage: failed with exit code 2",
    );
    expect(jobLine({ name: "coverage", status: "interrupted" })).toBe(
      "coverage: interrupted on the destination and not run again",
    );
    expect(transferHeadline({ ...base, status: "queued" })).toBe(
      "session-01 → Desktop: waiting for the destination",
    );
  });
});
