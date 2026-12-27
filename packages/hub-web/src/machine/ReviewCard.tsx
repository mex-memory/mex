import { useId, type ReactNode, type Ref } from "react";
import type { MachineReviewCard, MachineReviewRow } from "@mex/hub-contracts/machine";
import { Link } from "react-router-dom";
import { audienceLabels } from "./knowledge-labels";
import { CodeText } from "./CodeText";
import { reviewCategory } from "./review-model";
import styles from "./review.module.css";

function Paragraphs({ text }: { text: string }) {
  return <div className={styles.paragraphs}>
    {text.split(/\r?\n[\t ]*\r?\n/u).map((paragraph, index) => <p key={index}><CodeText text={paragraph} /></p>)}
  </div>;
}

function ReviewContent({ card }: { card: MachineReviewCard }) {
  const current = card.contradiction?.current;
  return <div className={styles.reading}>
    {current ? <div className={styles.comparison}>
      <div className={styles.current}>
        <h3>Current</h3>
        <ul>{current.map(({ key, claim, text, audience }) => <li key={key}>
          <strong>{claim}</strong><span>{audienceLabels[audience]}</span>
          {text && text !== claim && <Paragraphs text={text} />}
        </li>)}</ul>
      </div>
      <div className={styles.proposal}><h3>Proposal</h3><Paragraphs text={card.text} /></div>
    </div> : card.text !== card.claim && <Paragraphs text={card.text} />}
    {card.evidence?.map(({ label, text }, index) => <div className={styles.evidence} key={index}>
      <h3>{label}</h3><Paragraphs text={text} />
    </div>)}
    {card.choices?.some(({ evidence }) => evidence) && <dl className={styles.evidence}>
      {card.choices.map(({ key, label, evidence }) => evidence && <div key={key}><dt>{label}</dt><dd>{evidence}</dd></div>)}
    </dl>}
    {card.diff && <pre aria-label="File diff" className={styles.diff}>{card.diff}</pre>}
    <dl className={styles.details}>
      <div>
        <dt>Seen in {card.sources.count} {card.sources.count === 1 ? "source" : "sources"}</dt>
        <dd>{card.sources.producer}</dd>
        {card.sources.checkouts.map((path) => <dd className={styles.path} key={path}><code>{path}</code></dd>)}
      </div>
      {card.checks?.length ? <div><dt>Files checked</dt><dd>{card.checks.join(" · ")}</dd></div> : null}
      {card.checkedByModel && <div><dt>How it was checked</dt><dd>Checked by model.</dd></div>}
    </dl>
  </div>;
}

export function ReviewCard({ row, card, repo, titleRef, children, notice, footer, expanded, href, detailHref, home, attention, category }: {
  row: Pick<MachineReviewRow, "key" | "claim" | "reason"> & Partial<Pick<MachineReviewRow, "category" | "contradiction" | "checkedByModel">>;
  card?: MachineReviewCard;
  repo?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  children?: ReactNode;
  notice?: ReactNode;
  footer?: ReactNode;
  expanded?: boolean;
  href?: string;
  detailHref?: string;
  home?: boolean;
  attention?: boolean;
  category?: string;
}) {
  const id = useId();
  const Heading = home ? "h3" : "h2";
  const current = home && row.contradiction?.current.length === 1 ? row.contradiction.current[0]?.claim : undefined;
  const both = row.contradiction || row.category === "doubtful";
  return <article aria-labelledby={id} className={styles.card} data-review-card data-review-key={row.key}
    data-compact={home || undefined} data-attention={attention || undefined} data-expanded={expanded || undefined}>
    <div className={styles.summary}>
      <p className={styles.category} data-category>{category ?? reviewCategory(row)}{repo && <> · <code>{repo}</code></>}</p>
      <Heading id={id} className={styles.claim} ref={titleRef} tabIndex={-1}>
        {href ? <Link aria-current={expanded ? "page" : undefined} to={href}><CodeText text={row.claim} /></Link> : <CodeText text={row.claim} />}
      </Heading>
      <p className={styles.summaryReason}>
        {current && current !== row.claim
          ? <>Current note · <CodeText text={current} /></>
          : <CodeText text={row.reason} />}
        {both && detailHref && <Link className={styles.evidenceLink} to={detailHref}>{expanded ? "Hide details" : "See both"}</Link>}
      </p>
      {notice}
    </div>
    {footer}
    {children ?? (expanded && card && <ReviewContent card={card} />)}
  </article>;
}
