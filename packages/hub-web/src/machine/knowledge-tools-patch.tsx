export function KnowledgePatch({ patch }: { patch: string }) {
  return <pre><code>{patch.split("\n").map((line, index) => <span key={index}
    data-line={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}>{line}{"\n"}</span>)}</code></pre>;
}
