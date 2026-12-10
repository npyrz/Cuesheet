import { useState } from "react";
import type { ListedProject } from "@cuesheet/core";
import { bridge } from "./api/base.js";
import { ChatDesk } from "./components/ChatDesk.js";
import { UserSettings } from "./components/UserSettings.js";
import { TransferSettings } from "./components/TransferSettings.js";
import { ProviderSettings } from "./components/ProviderSettings.js";
import { LaunchSurface } from "./components/LaunchSurface.js";
import { MemoryInbox } from "./components/MemoryInbox.js";
import { DiagnosticsPanel } from "./components/DiagnosticsPanel.js";
import { UpdateBanner } from "./components/UpdateBanner.js";
import { UpdatesPanel } from "./components/UpdatesPanel.js";
import { useModal } from "./hooks/useModal.js";
import { isShowing } from "./store/reducer.js";
import { useDesk, type DeskApi } from "./store/useDesk.js";
import { LOADING, READY } from "./surface.js";

export function App() {
  const desk = useDesk();
  const [utility, setUtility] = useState<
    "updates" | "diagnostics" | "profile" | null
  >(null);
  const close = () => setUtility(null);
  return (
    <div className="desk">
      <UpdateBanner onOpen={() => setUtility("updates")} />
      {desk.project.status === "open" ? (
        <>
          {desk.state.error && (
            <div className="banner" role="alert">
              {desk.state.error}
              <button onClick={desk.dismissError}>Dismiss</button>
            </div>
          )}
          {isShowing(desk.state, desk.project.project.id) ? (
            <Workspace
              key={desk.project.project.id}
              project={desk.project.project}
              desk={desk}
              updates={() => setUtility("updates")}
              diagnostics={() => setUtility("diagnostics")}
            />
          ) : (
            <p role="status">Opening {desk.project.project.name}…</p>
          )}
        </>
      ) : (
        <LaunchSurface
          projects={desk.projects}
          load={
            desk.project.status === "loading"
              ? LOADING
              : desk.project.status === "failed"
                ? { status: "failed", error: desk.project.error }
                : READY
          }
          chooseDirectory={bridge()?.chooseDirectory}
          onOpen={(root) => void desk.openFolder(root)}
          onForget={(id) => void desk.forget(id)}
          onRetry={desk.retry}
          error={desk.state.error}
          onProfile={() => setUtility("profile")}
          onUpdates={() => setUtility("updates")}
          onDiagnostics={() => setUtility("diagnostics")}
        />
      )}
      {utility === "profile" && (
        <Dialog title="Settings" close={close}>
          <UserSettings />
          <TransferSettings />
        </Dialog>
      )}
      {utility === "updates" && <UpdatesPanel onClose={close} />}
      {utility === "diagnostics" && <DiagnosticsPanel onClose={close} />}
    </div>
  );
}

function Workspace({
  desk,
  project,
  updates,
  diagnostics,
}: {
  desk: DeskApi;
  project: ListedProject;
  updates: () => void;
  diagnostics: () => void;
}) {
  const [panel, setPanel] = useState<"settings" | "inbox" | null>(null);
  const close = () => setPanel(null);
  return (
    <>
      <ChatDesk
        desk={desk}
        project={project}
        onSettings={() => setPanel("settings")}
        onMemory={() => setPanel("inbox")}
      />
      {panel === "settings" && (
        <Dialog title="Settings" close={close}>
          <p>{project.root}</p>
          <UserSettings />
          <TransferSettings />
          <ProviderSettings desk={desk} />
          <h3>Desktop</h3>
          <button
            onClick={() => {
              close();
              updates();
            }}
          >
            Check for updates
          </button>{" "}
          <button
            onClick={() => {
              close();
              diagnostics();
            }}
          >
            Diagnostics
          </button>
        </Dialog>
      )}
      {panel === "inbox" && (
        <Dialog title="Memory inbox" close={close}>
          <MemoryInbox />
        </Dialog>
      )}
    </>
  );
}

function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const modal = useModal(close);
  return (
    <div className="scrim">
      <div
        {...modal}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header>{title}</header>
        <div className="body">{children}</div>
        <footer>
          <button onClick={close}>Close</button>
        </footer>
      </div>
    </div>
  );
}
