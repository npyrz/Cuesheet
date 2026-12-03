import { useEffect, useState } from "react";
import { apiUrl } from "../api/base.js";
import {
  UPDATE_POLL_MS,
  updateNotice,
  type UpdateSummary,
} from "../updates.js";

/** Persistent across projects; see `updates.ts` for why it only reads. */
export function UpdateBanner({
  onOpen,
}: {
  onOpen: () => void;
}): React.JSX.Element | null {
  const [status, setStatus] = useState<UpdateSummary>();
  const [dismissed, setDismissed] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const read = () => {
      void fetch(apiUrl("/updates"), { signal: controller.signal })
        .then((response) =>
          response.ok ? (response.json() as Promise<UpdateSummary>) : undefined,
        )
        .then((next) => {
          if (next && !controller.signal.aborted) setStatus(next);
        })
        // A daemon mid-restart is not news; the next poll answers.
        .catch(() => undefined);
    };
    read();
    const timer = setInterval(read, UPDATE_POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  const notice = updateNotice(status, dismissed);
  if (notice === null) return null;
  return (
    <div className="banner warn update-banner" role="status">
      {notice}
      <button type="button" onClick={onOpen}>
        How to update
      </button>
      <button type="button" onClick={() => setDismissed(status?.version)}>
        Later
      </button>
    </div>
  );
}
