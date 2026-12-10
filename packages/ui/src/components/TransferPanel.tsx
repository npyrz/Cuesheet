import { useCallback, useEffect, useState } from "react";
import type { TransferRecord, TransferSettingsView } from "@cuesheet/core";
import { request } from "../api/client.js";
import {
  describeSkips,
  jobFinished,
  jobLine,
  transferHeadline,
} from "../transfers.js";

interface DestinationJob {
  name: string;
  hours: { from: number; to: number } | null;
  availableNow: boolean;
}

interface Listing {
  path: string | null;
  parent: string | null;
  folders: string[];
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const leaf = (p: string) => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;

/**
 * Send a finished folder to a paired device from the open chat, and show each
 * transfer's receipt in that chat. Folder picking is a daemon listing limited
 * to approved folders, so it works the same in a browser and in Electron.
 */
export function TransferPanel({
  projectId,
  chatId,
}: {
  projectId: string;
  chatId: string;
}) {
  const [records, setRecords] = useState<TransferRecord[]>([]);
  const [picking, setPicking] = useState(false);
  const [settings, setSettings] = useState<TransferSettingsView>();
  const [listing, setListing] = useState<Listing>();
  const [destination, setDestination] = useState("");
  const [jobs, setJobs] = useState<DestinationJob[]>([]);
  const [job, setJob] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setRecords(
      await request<TransferRecord[]>(
        `/projects/${projectId}/transfers?chatId=${encodeURIComponent(chatId)}`,
      ),
    );
  }, [projectId, chatId]);
  useEffect(() => {
    setRecords([]);
    void refresh().catch(() => undefined);
  }, [refresh]);
  // Poll while anything can still change on its own: a send in progress, a
  // queued record the daemon will retry, or a job that has not finished.
  const sending = records.some(
    (r) =>
      r.status === "sending" ||
      r.status === "queued" ||
      r.status === "interrupted" ||
      (r.job !== undefined && !jobFinished(r.job.status)),
  );
  useEffect(() => {
    if (!sending) return;
    const timer = setInterval(() => {
      void refresh().catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [sending, refresh]);

  useEffect(() => {
    setJobs([]);
    setJob("");
    if (!picking || !destination) return;
    let live = true;
    // A destination that is off lists nothing; the send still queues.
    void request<DestinationJob[]>(
      `/transfer/destinations/${destination}/jobs`,
    ).then(
      (list) => live && setJobs(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [picking, destination]);

  async function browse(path?: string) {
    setError("");
    try {
      setListing(
        await request<Listing>(
          "/transfer/folders" +
            (path ? `?path=${encodeURIComponent(path)}` : ""),
        ),
      );
    } catch (e) {
      setError(message(e));
    }
  }
  async function openPicker() {
    setPicking(true);
    setError("");
    try {
      const s = await request<TransferSettingsView>("/transfer/settings");
      setSettings(s);
      setDestination((d) => d || s.destinations[0]?.id || "");
      await browse();
    } catch (e) {
      setError(message(e));
    }
  }
  async function send(folder: string) {
    setBusy(true);
    setError("");
    try {
      await request<TransferRecord>(`/projects/${projectId}/transfers`, {
        method: "POST",
        body: JSON.stringify({
          folder,
          destinationId: destination,
          chatId,
          ...(job && { job }),
        }),
      });
      setPicking(false);
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function retry(id: string) {
    setError("");
    try {
      await request(`/projects/${projectId}/transfers/${id}/retry`, {
        method: "POST",
        body: "{}",
      });
      await refresh();
    } catch (e) {
      setError(message(e));
    }
  }

  return (
    <div className="transfer-panel">
      {records.map((r) => (
        <div
          key={r.id}
          className="transfer-receipt"
          data-status={r.status}
          role="status"
        >
          <span>{transferHeadline(r)}</span>
          {r.receipt && (
            <small title={`Batch ${r.batchId}`}>
              Arrived at <code>{r.receipt.folder}</code>, checksums verified{" "}
              {new Date(r.receipt.committedAt).toLocaleString()}. Originals
              kept.
            </small>
          )}
          {r.skipped.length > 0 && (
            <small>Left for later: {describeSkips(r.skipped)}.</small>
          )}
          {r.error && <small role="alert">{r.error}</small>}
          {r.job && (
            <div className="transfer-job" data-status={r.job.status}>
              <small>{jobLine(r.job)}</small>
              {r.job.error && <small role="alert">{r.job.error}</small>}
              {r.job.report && (
                <details>
                  <summary>Report from {r.destination.name}</summary>
                  <pre>{r.job.report}</pre>
                </details>
              )}
            </div>
          )}
          {(r.status === "failed" ||
            r.status === "queued" ||
            r.status === "interrupted") && (
            <button type="button" onClick={() => void retry(r.id)}>
              {r.status === "failed" ? "Retry" : "Try now"}
            </button>
          )}
        </div>
      ))}
      {!picking ? (
        <button
          type="button"
          className="pill"
          onClick={() => void openPicker()}
          title="Copy a finished folder to a paired device and verify it on arrival"
        >
          ⇪ Send folder
        </button>
      ) : (
        <div className="transfer-picker">
          {settings && settings.destinations.length === 0 ? (
            <p>
              No paired destinations. Pair one in Settings → Transfers first.
            </p>
          ) : (
            <label>
              To{" "}
              <select
                value={destination}
                onChange={(e) => setDestination(e.target.value)}
              >
                {settings?.destinations.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {jobs.length > 0 && (
            <label>
              Then run{" "}
              <select value={job} onChange={(e) => setJob(e.target.value)}>
                <option value="">No job</option>
                {jobs.map((j) => (
                  <option key={j.name} value={j.name}>
                    {j.name}
                    {j.hours && ` (${j.hours.from}:00–${j.hours.to}:00)`}
                  </option>
                ))}
              </select>
            </label>
          )}
          {listing && (
            <ul className="transfer-folders" aria-label="Folders">
              {listing.path && (
                <li>
                  <button
                    type="button"
                    onClick={() => void browse(listing.parent ?? undefined)}
                  >
                    ↑ Up
                  </button>{" "}
                  <code>{listing.path}</code>{" "}
                  <button
                    type="button"
                    disabled={busy || !destination}
                    onClick={() => void send(listing.path!)}
                  >
                    Send this folder
                  </button>
                </li>
              )}
              {listing.folders.map((f) => (
                <li key={f}>
                  <button type="button" onClick={() => void browse(f)}>
                    {listing.path ? leaf(f) : f}
                  </button>
                </li>
              ))}
              {!listing.path && listing.folders.length === 0 && (
                <li>No approved folders. Add one in Settings → Transfers.</li>
              )}
            </ul>
          )}
          <button type="button" onClick={() => setPicking(false)}>
            Cancel
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
