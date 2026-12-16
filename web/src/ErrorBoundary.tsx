import { Component, type ReactNode } from "react";
import { clearOssdexLocalData } from "./LegalModal";

/** Shows a way out instead of a blank page when a render throws (e.g. corrupt saved data). */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{ padding: 32, maxWidth: 520, margin: "10vh auto", font: "inherit" }}>
        <h2>Something went wrong</h2>
        <p>The page hit an error. Reloading usually fixes it; if not, reset the data this site saved in your browser.</p>
        <button type="button" onClick={() => location.reload()}>Reload</button>{" "}
        <button
          type="button"
          onClick={() => {
            clearOssdexLocalData();
            location.reload();
          }}
        >
          Reset saved data
        </button>
      </div>
    );
  }
}
