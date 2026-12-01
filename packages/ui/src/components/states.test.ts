import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LaunchSurface } from "./LaunchSurface.js";
import type { Load } from "../surface.js";

const LOADING: Load = { status: "loading" };
const READY: Load = { status: "ready" };
const FAILED: Load = { status: "failed", error: "connect ECONNREFUSED" };

function html(element: React.JSX.Element): string {
  return renderToStaticMarkup(element);
}

function launch(load: Load): string {
  return html(
    createElement(LaunchSurface, {
      projects: [],
      load,
      onOpen: () => undefined,
      onForget: () => undefined,
      onRetry: () => undefined,
    }),
  );
}

describe("project launcher", () => {
  it.each([LOADING, READY, FAILED])("shows the $status state", (load) => {
    const kind =
      load.status === "ready"
        ? "empty"
        : load.status === "failed"
          ? "error"
          : "loading";
    expect(launch(load)).toContain(`data-kind="${kind}"`);
  });
});
