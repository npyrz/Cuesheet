import { useEffect, useState } from "react";
import type { PatchReview, Run } from "@cuesheet/core";
import { request } from "../api/client.js";

export function ReviewEvidence({
  project,
  run,
  active,
  progress,
}: {
  project: string;
  run: Run;
  active: boolean;
  progress?: PatchReview | undefined;
}) {
  const final = run.result?.review;
  const review = final ?? progress;
  const live = !final && !!progress;
  const url = `/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(run.id)}/review`;
  const [freshness, setFreshness] = useState<"current" | "stale" | "unknown">(
    "unknown",
  );
  const [revision, refresh] = useState(0);
  const [patch, setPatch] = useState<string>();
  const [error, setError] = useState("");
  const [application, setApplication] = useState(run.application);
  const [busy, setBusy] = useState(false);
  const manual = run.chat?.review?.delivery === "manual";
  const sha = review?.candidate?.sha256;
  useEffect(() => {
    if (live || !sha || (!active && revision === 0)) {
      setFreshness("unknown");
      return;
    }
    let mounted = true;
    let pending = false;
    const verify = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await request<{
          freshness: typeof freshness;
          application?: Run["application"];
        }>(url);
        if (mounted) {
          setFreshness(result.freshness);
          setApplication(result.application);
        }
      } catch {
        if (mounted) setFreshness("unknown");
      } finally {
        pending = false;
      }
    };
    void verify();
    const timer = active
      ? window.setInterval(() => void verify(), 30000)
      : undefined;
    window.addEventListener("focus", verify);
    return () => {
      mounted = false;
      clearInterval(timer);
      window.removeEventListener("focus", verify);
    };
  }, [url, sha, live, active, revision]);
  if (!review) return null;
  const initial = review.initialAttempt;
  const repairing = live && !!initial && !sha;
  const reviewer = run.chat?.review?.reviewer;
  const check = run.chat?.review?.check;
  return (
    <section className="patch-review" aria-label="Patch review">
      <strong>
        Patch review ·{" "}
        {live
          ? repairing
            ? "Writer is addressing findings"
            : "Verification in progress"
          : review.decision === "pass"
            ? "Passed"
            : review.decision === "fail"
              ? "Changes requested"
              : review.check && review.check.outcome !== "ok"
                ? "Check failed"
                : "Incomplete"}
      </strong>
      {initial && (
        <div>
          <strong>Initial patch</strong>{" "}
          <code title={initial.candidate?.sha256}>
            {initial.candidate?.sha256.slice(0, 12)}
          </code>
          <p>
            Reviewer · {reviewer?.id} · {initial.reviewerDecision}
          </p>
          {initial.check && (
            <p>
              Check · {initial.check.hook} · {initial.check.outcome}
            </p>
          )}
          {initial.findings?.map((f, i) => (
            <p key={i}>
              {f.severity} · {f.summary}
            </p>
          ))}
          <strong>Revised patch</strong>
        </div>
      )}
      {reviewer && (
        <p>
          Reviewer · {reviewer.id}
          {reviewer.model && " · " + reviewer.model}
          {((live && !repairing) || review.reviewerDecision) &&
            " · " + (review.reviewerDecision ?? "running")}
        </p>
      )}
      <p>
        {check
          ? `Check · ${check.name} · ${review.check?.outcome ?? (live && !repairing ? "running" : "not run")}`
          : "No check requested"}
      </p>
      {review.findings?.map((f, i) => (
        <p key={i}>
          {f.severity} · {f.summary}
        </p>
      ))}
      {!repairing && review.reason && <p role="status">{review.reason}</p>}
      {live && sha && (
        <p>
          Candidate <code title={sha}>{sha.slice(0, 12)}</code>
        </p>
      )}
      {!live && sha && (
        <>
          <p>
            Candidate <code title={sha}>{sha.slice(0, 12)}</code> ·{" "}
            {freshness === "stale"
              ? "Stale — workspace changed"
              : freshness === "current"
                ? manual && application !== "applied"
                  ? "Destination matches the starting snapshot"
                  : "Workspace matched at last check"
                : "Workspace match unverified"}
          </p>
          <button type="button" onClick={() => refresh((n) => n + 1)}>
            Check workspace
          </button>
          <button
            type="button"
            onClick={async () => {
              if (patch !== undefined) {
                setPatch(undefined);
                return;
              }
              try {
                setError("");
                refresh((n) => n + 1);
                setPatch(
                  (await request<{ patch: string }>(url + "?patch=1")).patch,
                );
              } catch {
                setError("The archived patch could not be loaded.");
              }
            }}
          >
            {patch === undefined
              ? "View candidate patch"
              : "Hide candidate patch"}
          </button>
          {manual && application === "applied" && (
            <p role="status">Applied to working copy</p>
          )}
          {manual &&
            application !== "applied" &&
            run.status === "done" &&
            review.decision === "pass" &&
            (!check || review.check?.outcome === "ok") && (
              <>
                <p>Awaiting Apply</p>
                {patch !== undefined && (
                  <button
                    type="button"
                    disabled={
                      busy ||
                      (freshness !== "current" && application !== "applying")
                    }
                    onClick={async () => {
                      setBusy(true);
                      setError("");
                      try {
                        await request(
                          url.slice(0, -"/review".length) + "/apply",
                          {
                            method: "POST",
                            body: JSON.stringify({ sha256: sha }),
                          },
                        );
                        setApplication("applied");
                      } catch (e) {
                        setError(
                          e instanceof Error
                            ? e.message
                            : "Could not apply the candidate.",
                        );
                      } finally {
                        setBusy(false);
                        refresh((n) => n + 1);
                      }
                    }}
                  >
                    Apply reviewed patch
                  </button>
                )}
              </>
            )}
          {error && <p role="alert">{error}</p>}
          {patch !== undefined && <pre>{patch || "Empty patch"}</pre>}
        </>
      )}
    </section>
  );
}
