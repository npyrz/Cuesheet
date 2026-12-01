import { useState, useEffect } from "react";
import { fetchChatMemory, saveChatMemory } from "../api/client.js";
import { useModal } from "../hooks/useModal.js";
export function SharedMemory({
  project,
  close,
  inbox,
}: {
  project: string;
  close: () => void;
  inbox: () => void;
}) {
  const modal = useModal(close);
  const [text, setText] = useState("");
  const [revision, setRevision] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sources, setSources] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void fetchChatMemory(project)
      .then((v) => {
        if (live) {
          setText(v.text || (v.imported?.text ?? ""));
          setSources(v.text ? [] : (v.imported?.sources ?? []));
          setRevision(v.revision);
        }
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
    };
  }, [project]);
  return (
    <div className="scrim">
      <section
        {...modal}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Shared project memory"
      >
        <header>Shared project memory</header>
        <div className="body">
          <label htmlFor="shared-notes">CUESHEET.md</label>
          <p>
            Every lead and subagent receives these project notes at the start of
            a chat turn.
          </p>
          {sources.length > 0 && (
            <p className="memory-imported">
              No Cuesheet memory yet. Agents are already reading{" "}
              {sources.join(", ")}; it is shown below. Save to keep it as
              CUESHEET.md and edit it here from now on.
            </p>
          )}
          <textarea
            id="shared-notes"
            rows={12}
            value={text}
            disabled={!revision || busy}
            onChange={(e) => setText(e.target.value)}
            style={{ width: "100%" }}
          />
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          <button onClick={inbox}>Commons inbox</button>
          <button onClick={close}>Close</button>
          <button
            className="primary"
            disabled={!revision || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await saveChatMemory(project, text, revision);
                close();
              } catch (e) {
                setError(String(e));
                setBusy(false);
              }
            }}
          >
            Save memory
          </button>
        </footer>
      </section>
    </div>
  );
}
