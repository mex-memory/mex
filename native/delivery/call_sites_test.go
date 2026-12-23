package delivery

import (
	"strings"
	"testing"
)

func TestCurrentCalls(t *testing.T) {
	const left = "await queue.beforeDispatch(event);"
	const right = "const sent = await queue.afterDispatch(event);"
	const src = left + "\n" + right
	names := []string{"beforeDispatch", "afterDispatch"}
	if a, b := sharedCalls(src, names); a != 1 || b != 2 {
		t.Fatal(a, b)
	}
	for _, bad := range []string{right, src + "\n" + left, "// " + src, strings.Replace(src, "queue.", "api.", 1), strings.Replace(src, "(event)", "(other)", 1), left + strings.Repeat("\n", 45) + right} {
		if a, b := sharedCalls(bad, names); a != 0 || b != 0 {
			t.Errorf("ambiguous example %d/%d", a, b)
		}
	}
}
func TestCurrentCallsInHost(t *testing.T) {
	const file = "queue.js"
	const src = "async function publish(queue,event){\n await queue.beforeDispatch(event);\n const result = await queue.afterDispatch(event);\n return result\n}"
	const note = "When adding a dispatch callback, pass the event object as `beforeDispatch` and `afterDispatch` have received since v3, instead of passing a key."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			path := f.file(file, src)
			f.heldLearned(spec{id: "mx_dispatch", kind: "rule", scope: "**", level: "personal", source: "review", sourceQuote: "Both `beforeDispatch` and `afterDispatch` receive the event object since v3.", ref: "https://github.com/example/queue/pull/27", evidence: "review", label: "Learned, trial. Learned from 1 PR", producer: "learn-deeper", oneLine: note})
			f.start("startup")
			f.task("Add a dispatch callback. Pass the event object to it using the same convention as beforeDispatch.")
			view := read(path, src)
			if agent == "codex" {
				view = shell("cat "+file, src, true)
			}
			got := f.send(f.event(postKind(agent), view))
			if strings.Contains(got, "since v3") || strings.Contains(got, "passing a key") || !strings.Contains(got, "queue.js:2") || !strings.Contains(got, "queue.js:3") {
				t.Errorf("got %q", got)
			}
		})
	}
}
