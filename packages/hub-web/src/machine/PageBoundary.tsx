import { Component, type ReactNode } from "react";
import { Button } from "../components/primitives/button";
import { HubBrand } from "./ui";
import styles from "./machine.module.css";

interface Props { children: ReactNode; standalone?: boolean; path?: string }
interface State { failed: boolean; path?: string }

/** A stale tab can ask for a page bundle removed by an update. React.lazy caches
 * rejections, so retry by reloading the document, never by replaying a write. */
export class PageBoundary extends Component<Props, State> {
  state: State = { failed: false, path: this.props.path };

  // A key on the boundary would also reset healthy pages, losing list focus
  // and drafts when opening a detail on the same screen.
  static getDerivedStateFromProps({ path }: Props, state: State) {
    return path !== state.path ? { path, failed: false } : null;
  }

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    const content = (
      <div className={styles.signIn} role="alert">
        {this.props.standalone && <HubBrand />}
        <h2 className={styles.pageTitle}>This page couldn’t load</h2>
        <p>Reload the page. If it still won’t open, run <code>mex</code> in your terminal for a new link.</p>
        <div><Button onClick={() => window.location.reload()} type="button">Reload page</Button></div>
      </div>
    );
    return this.props.standalone ? <main className={styles.fullPage}>{content}</main> : content;
  }
}
