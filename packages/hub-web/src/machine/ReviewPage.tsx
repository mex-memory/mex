import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { MachineProject, MachineReviewCard, MachineReviewQueue } from "@mex/hub-contracts/machine";
import { ArrowRight, CircleCheck, X } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { getReviewCard, reviewProblem } from "./review-api";
import { combineReviewRows, type AttentionCard } from "./review-attention";
import { useReviewActions, useReviewCard, useReviewQueue, useReviewRefresh } from "./review-data";
import type { ReviewActions, ReviewApplied, ReviewPreview } from "./types";
import { orderReviewRows, repoPrefix, reviewHref } from "./review-model";
import { ReviewAttention } from "./ReviewAttention";
import { ReviewText } from "./ReviewCard";
import { ReviewFocus } from "./ReviewFocus";
import { PageRequestState, type PageLoad } from "./ui";
import shared from "./machine.module.css";
import styles from "./review.module.css";

export type ReviewConnection = ControlConnection;

const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

type Scope = { project?: MachineProject; projects: readonly MachineProject[]; attention?: readonly AttentionCard[] };
type ViewProps = Scope & {
  queue?: MachineReviewQueue;
  review: ReviewActions;
  fixtureCards?: readonly MachineReviewCard[];
  card?: MachineReviewCard;
  live?: ReviewConnection;
  load?: PageLoad;
  detailLoad?: PageLoad;
  showMore?: () => void;
  showPrevious?: () => void;
  offset?: number;
  loadingMore?: boolean;
};

export default function ReviewPage(props: Scope & ({ review: ReviewPreview; live?: undefined } | { live: ReviewConnection; review?: undefined })) {
  if (props.live) return <LiveReviewPage {...props} live={props.live} />;
  return <ReviewView {...props} queue={props.review.queue} fixtureCards={props.review.queue?.cards} review={props.review} />;
}

function LiveReviewPage({ live, project, projects, attention }: Scope & { live: ReviewConnection }) {
  const { cardKey } = useParams();
  const [pageIndex, setPageIndex] = useState(0);
  const queue = useReviewQueue(project?.id, live.events);
  const pages = queue.data?.pages ?? [];
  const first = pages[0];
  const currentIndex = Math.min(pageIndex, Math.max(0, pages.length - 1));
  const current = pages[currentIndex];
  const offset = pages.slice(0, currentIndex).reduce((sum, page) => sum + page.cards.length, 0);
  const scopedKey = cardKey && (!project || cardKey.startsWith(project.id + ":")) ? cardKey : undefined;
  const item = useReviewCard(scopedKey, live.events);
  const act = useReviewActions(live.csrfToken, live.reportDataError);
  const refresh = useReviewRefresh();
  const queueError = queue.isError && !reviewProblem(queue.error, "REVIEW_CHANGED");
  const detailError = item.isError && !(item.error instanceof HubProblemError && item.error.status === 404);
  const error = queueError ? queue.error : detailError ? item.error : undefined;
  useEffect(() => { if (error) live.reportDataError(error); }, [error, live.reportDataError]);
  useEffect(() => {
    if (reviewProblem(queue.error, "REVIEW_CHANGED")) setPageIndex(0);
  }, [queue.error]);

  async function more() {
    const next = currentIndex + 1;
    if (next < pages.length) setPageIndex(next);
    else {
      const result = await queue.fetchNextPage({ cancelRefetch: false });
      if (result.data && result.data.pages.length > next) setPageIndex(next);
    }
  }

  return <ReviewView project={project} projects={projects} attention={attention} live={live} review={{ act, removeCompleted: refresh }}
    queue={first && { ...first, cards: current.cards, nextCursor: current.nextCursor }}
    card={item.data} load={{ loading: queue.isPending || !current?.cards.length && Boolean(first?.updatingSince), error: queueError, retry: () => void queue.refetch() }}
    detailLoad={{ loading: Boolean(scopedKey && item.isPending), error: detailError, retry: () => void item.refetch() }}
    offset={offset} loadingMore={queue.isFetchingNextPage}
    showPrevious={currentIndex > 0 ? () => setPageIndex(currentIndex - 1) : undefined}
    showMore={current?.nextCursor ? () => void more() : undefined} />;
}

function canUseShortcut(event: KeyboardEvent) {
  const target = event.target;
  return !event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    && !event.nativeEvent.isComposing && target instanceof HTMLElement
    && !target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='dialog'], [role='alertdialog']");
}

function itemHref(key: string, search: string, retired = false, repo?: string) {
  return repoPrefix(repo) + (retired ? "/knowledge/items/forgotten" + search + "#" + encodeURIComponent(key)
    : "/knowledge/items/" + encodeURIComponent(key) + search);
}

function ReviewView({ project, projects, attention = [], review, queue, fixtureCards, card: liveCard, live, load, detailLoad,
  showMore, showPrevious, offset = 0, loadingMore }: ViewProps) {
  const { cardKey } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const title = useRef<HTMLHeadingElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | null | undefined>(undefined);
  const routeFocus = useRef<string | null | undefined>(undefined);
  const previous = useRef<readonly string[]>([]);
  const seen = useRef(new Set<string>());
  const moreRequested = useRef(false);
  const focused = useRef<string | undefined>(undefined);
  const handled = useRef(new Set<string>());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [toast, setToast] = useState<ReviewApplied>();
  const repoId = project?.id;
  const repoNames = new Map(projects.map(({ id, name }) => [id, name]));
  const filtered = (queue?.cards ?? []).filter(row => (!repoId || row.repoId === repoId) && !removed.has(row.key));
  const listed = live ? filtered : orderReviewRows(filtered);
  const detail = cardKey && !removed.has(cardKey) ? liveCard?.key === cardKey ? liveCard : fixtureCards?.find(row => row.key === cardKey) : undefined;
  // A deep link can point to a card beyond this page. Once it was in the list,
  // the refreshed list is authoritative about its removal.
  const deepLink = detail && !listed.some(row => row.key === detail.key) && !seen.current.has(detail.key);
  const rows = combineReviewRows(deepLink ? [...listed, detail] : listed, attention, Boolean(project));
  const keys = rows.map(row => row.key);
  const total = (repoId ? queue?.byRepo[repoId] : queue?.total) ?? 0;
  const loading = load?.loading ?? !queue;
  const partial = queue?.partial;
  const href = (key?: string) => reviewHref(repoId, key, location.search);
  const rowElement = (key?: string | null) => Array.from(page.current?.querySelectorAll<HTMLElement>("[data-review-key]") ?? [])
    .find(element => element.dataset.reviewKey === key);
  const focus = (key?: string | null) => (rowElement(key)?.querySelector<HTMLElement>("h2") ?? title.current)?.focus();

  useLayoutEffect(() => {
    if (routeFocus.current !== undefined && !cardKey) {
      focus(routeFocus.current);
      routeFocus.current = undefined;
    } else if (pendingFocus.current === undefined) focus(cardKey);
  }, [cardKey, location.key, Boolean(cardKey && keys.includes(cardKey))]);

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = keys;
    keys.forEach(key => seen.current.add(key));
    const oldFocus = focused.current;
    if (pendingFocus.current !== undefined) {
      const target = pendingFocus.current;
      pendingFocus.current = undefined;
      focus(target);
    } else if (oldFocus && before.includes(oldFocus) && !keys.includes(oldFocus) && document.activeElement === document.body) {
      focus(keys[Math.min(before.indexOf(oldFocus), keys.length - 1)]);
    } else if (moreRequested.current && !loadingMore) {
      const added = keys.find(key => !before.includes(key));
      if (added) {
        moreRequested.current = false;
        if (document.activeElement?.hasAttribute("data-review-paging") || document.activeElement === document.body) focus(added);
      }
    }
  });

  function complete(key: string, result?: ReviewApplied) {
    if (handled.current.has(key)) return;
    handled.current.add(key);
    const index = keys.indexOf(key);
    pendingFocus.current = keys[index + 1] ?? keys[index - 1] ?? null;
    setRemoved(current => new Set(current).add(key));
    if (result) setToast(result);
    if (cardKey === key) {
      routeFocus.current = pendingFocus.current;
      navigate(href(), { replace: true });
    }
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!canUseShortcut(event)) return;
    const position = (event.target as HTMLElement).closest<HTMLElement>("[data-review-key]")?.dataset.reviewKey;
    const current = position ?? cardKey ?? keys[0];
    const shortcut = event.key.toUpperCase();
    if (!event.repeat && ["S", "K", "E"].includes(shortcut)) {
      const action = rowElement(current)?.querySelector<HTMLButtonElement>(`button[aria-keyshortcuts="${shortcut}"]`);
      if (!action || action.disabled) return;
      event.preventDefault();
      action.click();
      return;
    }
    const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!direction) return;
    const index = current ? keys.indexOf(current) : -1;
    const next = keys[index < 0 ? direction > 0 ? 0 : keys.length - 1 : index + direction];
    if (next) {
      event.preventDefault();
      focus(next);
    }
  }

  return <div className={styles.page} onKeyDown={keyDown} ref={page}
    onFocusCapture={event => { focused.current = event.target.closest<HTMLElement>("[data-review-key]")?.dataset.reviewKey; }}>
    <h2 className={shared.srOnly} ref={title} tabIndex={-1}>Review</h2>
    <p className={styles.intro}>Only you can decide these. Each takes one click. Nothing breaks if you leave them: anything the code made false is already held back from your agents.</p>
    {queue?.updatingSince && <p className={styles.status} role="status">Updating…</p>}
    {(loading || load?.error) && <PageRequestState name="Review" {...load} loading={loading} />}
    {partial && <ul className={styles.partial} aria-label="Review reading limits">
      {partial.map(({ note, repoId: id }) => <li key={id ?? "all"}>{id && repoNames.has(id) ? repoNames.get(id) + " · " : ""}{note}</li>)}
    </ul>}
    {rows.length > 0 && <section aria-keyshortcuts="ArrowUp ArrowDown" aria-label="Review queue">
      <ol className={styles.cards} role="list">
        {rows.map(row => {
          if ("type" in row) return <li key={row.key}><ReviewAttention card={row} live={live} /></li>;
          const expanded = cardKey === row.key;
          const full = expanded && detail ? detail : fixtureCards?.find(card => card.key === row.key);
          return <li key={row.key}>
            <ReviewFocus card={full ?? { ...row, text: row.claim }} expanded={expanded && Boolean(full)}
              href={href(row.key)} detailHref={expanded ? href() : href(row.key)}
              repo={!project ? repoNames.get(row.repoId) : undefined} live={Boolean(live)} review={review}
              titleRef={undefined} leaving={false} loadCard={live && !full ? () => getReviewCard(row.key) : undefined}
              onApplied={result => complete(row.key, result)}
              onHandled={() => { complete(row.key); review.removeCompleted(row.key); }} />
            {expanded && <div className={styles.detailStatus}>
              {(detailLoad?.loading || detailLoad?.error) && <PageRequestState name="Review" {...detailLoad} />}
              {full && !row.contradiction && row.category !== "doubtful" && <Link to={href()}>Hide details</Link>}
            </div>}
          </li>;
        })}
      </ol>
      {listed.length < total && <p className={styles.status}>Showing {listed.length ? `${offset + 1}–${offset + listed.length}` : 0} of {total} waiting</p>}
      {showPrevious && <Button className={styles.more} onClick={() => { moreRequested.current = true; showPrevious(); }}
        data-review-paging="" type="button" variant="outline">Previous cards</Button>}
      {showMore && <Button className={styles.more} disabled={loadingMore}
        data-review-paging="" focusableWhenDisabled aria-describedby={loadingMore ? "review-more-status" : undefined}
        onClick={() => { moreRequested.current = true; showMore(); }} type="button" variant="outline">
        {loadingMore ? "Loading…" : "Show more"}
      </Button>}
      {loadingMore && <p className={shared.srOnly} id="review-more-status" role="status">Loading more cards.</p>}
    </section>}
    {cardKey && !keys.includes(cardKey) && !loading && !detailLoad?.loading && !load?.error &&
      <p className={styles.status + " " + styles.gone} role="status">This card is no longer waiting. <Link to={href()}>Back to Review</Link></p>}
    {!loading && !load?.error && !rows.length && !cardKey && !partial && <section aria-labelledby="review-empty-title" className={styles.empty}>
      <h2 id="review-empty-title">Nothing to review.</h2>
      <p>MEX will ask when it learns something worth sharing.</p>
      <Link className={shared.textLink} to={repoPrefix(repoId) + "/knowledge" + location.search}>Open Knowledge <ArrowRight aria-hidden="true" /></Link>
    </section>}
    {!loading && <details className={styles.answered}>
      <summary>Answered in the last 7 days ({queue?.answered?.total ?? 0})</summary>
      {queue?.answered?.items.length ? <ul>{queue.answered.items.map(answer => <li key={answer.repoId + ":" + answer.id}>
        <time dateTime={answer.at}>{dayMonth.format(new Date(answer.at))}</time>
        {answer.claim && <span><ReviewText text={answer.claim} /></span>}
        <b>{answer.choice}</b>
        {answer.knowledgeKey && <Link to={itemHref(answer.knowledgeKey, location.search, answer.choice === "Retired", repoId)}>Open item</Link>}
      </li>)}</ul> : <p>No answers recorded in the last 7 days.</p>}
    </details>}
    <div aria-live="polite" className={styles.toastRegion} role="status">
      {toast && <div className={styles.toast}>
        <CircleCheck aria-hidden="true" />
        <div>
          <p><strong>{toast.toast}</strong></p>
          {toast.outcome === "shared" && <p>Commit it to share with your team</p>}
          {toast.knowledgeKey && <Link className={shared.textLink} to={itemHref(toast.knowledgeKey, location.search, toast.outcome === "retired", repoId)}>
            {toast.outcome === "retired" ? "View in Forgotten" : "Open in Knowledge"} <ArrowRight aria-hidden="true" />
          </Link>}
        </div>
        <Button aria-label="Dismiss notification" onClick={() => { setToast(undefined); focus(); }} size="icon-sm" type="button" variant="ghost"><X aria-hidden="true" /></Button>
      </div>}
    </div>
  </div>;
}
