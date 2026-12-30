package delivery

import (
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/delivery/rank"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record/place"
)

// Trigger strength tiers (sheet 30, ranking step 2). Lower is stronger.
const (
	tierPattern = 1 // exact anti-pattern, failure signature, rejected option in code
	tierCommand = 2 // the recipe's own command
	tierFile    = 3 // a scope naming the file itself
	tierFolder  = 4 // a scope over a folder
	tierPrompt  = 5 // words in the prompt
)

// Moment names stored in deliveries.moment.
const (
	momentRead     = "read"
	momentReadRisk = "read-risk"
	momentEdit     = "edit"
	momentCommand  = "command"
	momentFailure  = "failure"
	momentRejected = "rejected"
	momentCreate   = "create"
	momentPrompt   = "prompt"
	momentAnchor   = "anchor-touch"
)

// toolView is one tool call reduced to what moments need, with the repo
// resolved from the touched file (or the command's folder), never the shell's.
type toolView struct {
	numberedBatch    bool // native Claude Read results can carry line numbers
	focus            readFocus
	start, end       int
	readFromStart    bool // true only for a known file prefix, never a shell tail
	name             contract.ToolName
	path             string // absolute, forward slashes
	rel              string // relative to the checkout, forward slashes
	command          string
	removed          string // bounded old edit text
	removedTruncated bool
	added            string // text the call adds: edit new, write content, patch additions
	editKey          string
	knownEdit        bool
	appended         bool
	blind            bool // a shell write whose new bytes are not in the command
	created          bool
	failed           bool
	unknown          bool // the agent gave no exit status (Codex 0.165 shell output)
	unconfirmedShell bool // a path inferred from a command with no confirmed success
	output           *contract.ToolOutput
	project          string
	checkout         string
	subagent         bool // the call is a subagent's
}

type candidate struct {
	requestedAction bool
	matrixHint      bool
	requestedTest   bool
	anchorPaths     []string
	anchorRelease   bool
	noticeDone      bool // the agent already opened the evidence or edited this package
	item            *entries.Item
	moment          string
	tier            int
	exempt          bool // exact matches: never held back by the budget
	reserve         bool // failure fixes and corrections use the reserved lane
	rel             string
	resend          bool // the ledger has it, but the agent's transcript no longer does
	control         bool // the same eligible moment suppressed by epoch dedupe
	lineOnly        bool // always the one-line form: a moment recipe (~40 tokens)
	// pointer: a prompt-time item goes out as its one line and the command
	// that reads it in full, never as its whole text.
	pointer bool
}

// Resolver finds the registered checkout for a path. isFile is false for a
// folder (a command's working folder).
type Resolver func(path string, isFile bool) (project, checkout string)

func slash(p string) string { return strings.ReplaceAll(p, "\\", "/") }

// relTo resolves OS aliases and links before comparing containment, including
// a prospective file whose parent exists. Checkout mirrors use real paths. The
// result keeps the file system's own spelling, as git and entry scopes write
// it: a record path is lower-cased on Windows, and a scope is not.
func relTo(checkout, p string) (string, bool) {
	if checkout == "" || p == "" {
		return "", false
	}
	// Checkout mirrors use real paths; payloads can use an OS alias such as
	// /var on macOS. Resolve the same anchor before comparing containment.
	root := checkout
	if real, err := place.RealPath(checkout); err == nil {
		root = real
	}
	if rel, ok := place.RelativeToCheckout(root, p); ok {
		return rel, true
	}
	// A file the call is about to create: its folder has the real spelling.
	if parent, err := place.RealPath(filepath.Dir(p)); err == nil {
		if parent == root {
			if _, err := os.Lstat(filepath.FromSlash(p)); os.IsNotExist(err) {
				return filepath.Base(filepath.FromSlash(p)), true
			}
		} else if rel, ok := place.RelativeToCheckout(root, filepath.Dir(p)); ok {
			return path.Join(rel, filepath.Base(filepath.FromSlash(p))), true
		}
	}
	if real, err := place.RealPath(p); err == nil {
		p = real
	} else if parent, err := place.RealPath(filepath.Dir(p)); err == nil {
		p = filepath.Join(parent, filepath.Base(p))
	}
	return plainRel(root, p)
}

func plainRel(checkout, p string) (string, bool) {
	r, err := filepath.Rel(filepath.FromSlash(checkout), filepath.FromSlash(p))
	if err != nil {
		return "", false
	}
	r = slash(r)
	if r == ".." || strings.HasPrefix(r, "../") || filepath.IsAbs(r) {
		return "", false
	}
	if r == "." {
		r = ""
	}
	return r, true
}

// views turns the event's tools into toolViews, each in its own repo.
func views(ev contract.Event, resolve Resolver) []toolView {
	return viewsAt(ev, resolve, time.Time{})
}

func viewsAt(ev contract.Event, resolve Resolver, at time.Time) []toolView {
	post := ev.Kind == contract.PostTool || ev.Kind == contract.PostToolBatch || ev.Kind == contract.PostToolFailure
	tools := ev.Batch
	if ev.Tool != nil {
		tools = append([]contract.Tool{*ev.Tool}, tools...)
	}
	if len(tools) > 64 {
		tools = tools[:64]
	}
	var out []toolView
	for i := range tools {
		t := tools[i]
		base := toolView{name: t.Name, output: t.Output, project: ev.ProjectID, checkout: ev.Checkout, start: 1, subagent: ev.AgentID != ""}
		if !at.IsZero() && (t.Name == contract.ToolEdit || t.Name == contract.ToolWrite || t.Name == contract.ToolPatch || t.Name == contract.ToolShell) {
			base.editKey = capture.RuleEditKey(ev, t, at)
		}
		if t.Input.Offset != nil {
			base.start = max(1, *t.Input.Offset)
		}
		base.numberedBatch = ev.Agent == "claude-code" && ev.Kind == contract.PostToolBatch && t.Name == contract.ToolRead
		base.readFromStart = t.Name == contract.ToolRead && (t.Input.Offset == nil || *t.Input.Offset == 1 || *t.Input.Offset == 0)
		if t.Input.Limit != nil && *t.Input.Limit > 0 {
			base.end = base.start + *t.Input.Limit - 1
		}
		base.failed = ev.Kind == contract.PostToolFailure
		// A Read result contains file text, even if it starts with "Exit code:".
		if t.Name != contract.ToolRead || t.Output != nil && t.Output.ExitCode != nil {
			base.failed = base.failed || codexFailed(base)
		}
		// Filter each file call before its path can spend a reminder or enter
		// the epoch's edited files. Pre-tool checks still see proposed edits.
		// Shell failures and changes proved by a diff have their own paths.
		if post && !completedResult(base) {
			switch t.Name {
			case contract.ToolRead, contract.ToolEdit, contract.ToolWrite, contract.ToolPatch:
				continue
			}
		}
		base.unknown = !base.failed && exitUnknown(t.Output)
		switch t.Name {
		case contract.ToolShell:
			base.command = t.Input.Command
			folder := slash(ev.Cwd)
			if d := cdTarget(t.Input.Command); d != "" {
				if filepath.IsAbs(filepath.FromSlash(d)) {
					folder = slash(d)
				} else if folder != "" {
					folder = slash(filepath.Join(filepath.FromSlash(folder), filepath.FromSlash(d)))
				}
			}
			if folder != "" {
				base.path = folder
				if resolve != nil {
					base.project, base.checkout = resolve(folder, false)
				}
			}
			out = append(out, base)
			// A shell command that reads files (cat, sed -n, head, nl and the
			// PowerShell forms) is a read of each: Codex has no read tool of
			// its own. The output is the file text only when one file is read.
			if !base.failed {
				confirmed := shellResultKnown(ev.Agent, base, t.Output)
				reads := shellparse.Reads(t.Input.Command, filepath.FromSlash(folder), ev.Agent == "codex")
				for i, r := range reads {
					if i >= 8 {
						break
					}
					v := toolView{name: contract.ToolRead, path: slash(r.Path), project: ev.ProjectID, checkout: ev.Checkout, start: max(1, r.Offset), subagent: base.subagent, unconfirmedShell: !confirmed}
					v.readFromStart = len(reads) == 1 && shellparse.ReadPrefix(t.Input.Command, r)
					if r.Limit > 0 {
						v.end = v.start + r.Limit - 1
					}
					if r.Tail > 0 {
						v.start = 1
						v.end = 0
					}
					if len(reads) == 1 {
						v.output = t.Output
					} else if t.Output != nil && t.Output.OK && !t.Output.Interrupted {
						// Several files share one stdout. Counting the read
						// releases an anchored rule; mixing the text would
						// let one file's output trip a rule about another.
						v.output = &contract.ToolOutput{OK: true}
					}
					if resolve != nil {
						v.project, v.checkout = resolve(v.path, true)
					}
					out = append(out, v)
				}
				if t.Output == nil || (t.Output.OK && !t.Output.Interrupted) {
					writes := shellWriteViews(t.Input.Command, filepath.FromSlash(ev.Cwd), ev, t.Output, resolve)
					for i := range writes {
						writes[i].unconfirmedShell = !confirmed
						writes[i].subagent = base.subagent
					}
					// One write, and a result the host actually reported. A blind
					// write still gets no outcome: the bytes are not in the command.
					if len(writes) == 1 && len(shellparse.Segments(t.Input.Command)) == 1 && confirmed {
						writes[0].editKey = base.editKey
					}
					out = append(out, writes...)
				}
			}
		case contract.ToolPatch:
			for _, f := range t.Input.Files {
				v := base
				v.path = slash(f.Path)
				var b strings.Builder
				for _, h := range f.Hunks {
					old := boundedText(h.Old, 32768-len(v.removed))
					v.removedTruncated = v.removedTruncated || len(old) < len(h.Old)
					v.removed += old
					b.WriteString(h.New)
					b.WriteByte('\n')
				}
				v.added = b.String()
				v.knownEdit = len(f.Hunks) > 0 || f.Kind == "delete"
				v.created = f.Kind == "add"
				if resolve != nil {
					v.project, v.checkout = resolve(v.path, true)
				}
				out = append(out, v)
			}
		default:
			if v, ok := structuredEdit(ev, t, base, at); ok {
				if post && !completedResult(v) {
					continue
				}
				if resolve != nil {
					v.project, v.checkout = resolve(v.path, true)
				}
				out = append(out, v)
				continue
			}
			if t.Input.Path == "" {
				continue
			}
			base.path = slash(t.Input.Path)
			switch t.Name {
			case contract.ToolEdit:
				if t.Input.Old != nil {
					base.removed = boundedText(*t.Input.Old, 32768)
					base.removedTruncated = len(base.removed) < len(*t.Input.Old)
				}
				if t.Input.New != nil {
					base.added = *t.Input.New
					base.knownEdit = t.Input.Old != nil
				}
			case contract.ToolWrite:
				if t.Input.Content != nil {
					base.added = *t.Input.Content
					base.knownEdit = true
				}
				base.created = writeCreated(t)
			}
			if resolve != nil {
				base.project, base.checkout = resolve(base.path, t.Name != contract.ToolSearch && t.Name != contract.ToolGlob)
			}
			out = append(out, base)
		}
	}
	for i := range out {
		out[i].rel, _ = relTo(out[i].checkout, out[i].path)
		if out[i].checkout == "" {
			out[i].project = ""
		}
	}
	return out
}

// shellResultKnown is true when this host's event is a finished successful
// command. Codex prints "Exit code:" on a command that actually finished; a
// missing line has also been seen on a failed command, so it is not proof.
// Other hosts send success and failure as different events.
func shellResultKnown(agent string, base toolView, output *contract.ToolOutput) bool {
	if output == nil || !output.OK || output.Interrupted || output.Background || base.failed {
		return false
	}
	if agent == "codex" && base.unknown {
		return false
	}
	return true
}

// shellWriteViews is a write made through the shell. The new text is the
// speed bump's input when the command already contains it (a heredoc, a
// here-string, an echo argument, a string passed to writeFileSync). Otherwise
// the path is recorded and the file is checked after the command runs.
func shellWriteViews(command, cwd string, ev contract.Event, output *contract.ToolOutput, resolve Resolver) []toolView {
	if cwd == "" {
		cwd = ev.Cwd
	}
	var out []toolView
	for i, w := range shellparse.Writes(command, cwd) {
		if i >= 20 {
			break
		}
		path := slash(w.Path)
		project, check := ev.ProjectID, ev.Checkout
		if resolve != nil {
			project, check = resolve(path, true)
		}
		if check == "" {
			check = ev.Checkout
		}
		if _, ok := relTo(check, path); !ok {
			continue
		}
		v := toolView{name: contract.ToolWrite, path: path, project: project, checkout: check, command: command, blind: !w.Visible, appended: w.Append}
		if w.Visible {
			text := w.Text
			if w.Append && ev.Kind == contract.PreTool {
				if old, known := currentText(path); known {
					text = old + text
				} else {
					v.blind = true
					text = ""
				}
			}
			v.added = text
			v.knownEdit = true
		}
		if output != nil && output.OK {
			v.output = &contract.ToolOutput{OK: true}
		}
		out = append(out, v)
	}
	return out
}

// writeCreated reads the creation fact from the payload. Claude's Write tool
// reports `"type":"create"` (structured) or "File created successfully"
// (the text the model saw in a batch). Before the tool runs, a missing file
// means the call creates it.
func writeCreated(t contract.Tool) bool {
	if t.Output == nil {
		_, err := os.Lstat(filepath.FromSlash(t.Input.Path))
		return os.IsNotExist(err)
	}
	text := t.Output.Text
	if len(text) > 4096 {
		text = text[:4096]
	}
	return strings.Contains(text, `"type":"create"`) || strings.Contains(text, "File created successfully")
}

func inScope(item *entries.Item, rel string) bool {
	for _, re := range item.Scopes {
		if re.MatchString(rel) {
			return true
		}
	}
	return false
}

// scopeTier is tierFile when a scope names exactly this file, else tierFolder.
func scopeTier(item *entries.Item, rel string) int {
	for _, s := range item.Entry.Scope {
		if s == rel {
			return tierFile
		}
	}
	return tierFolder
}

// folderInScope accepts a command's folder when an entry's scope covers it or
// anything under it: a recipe for `apps/api/**` applies inside apps/api.
func folderInScope(item *entries.Item, rel string) bool {
	if rel == "" {
		return true
	}
	for _, s := range item.Entry.Scope {
		if s == "**" || s == "**/*" {
			return true
		}
		base := strings.TrimSuffix(strings.TrimSuffix(s, "/**"), "/*")
		if base == rel || strings.HasPrefix(rel+"/", base+"/") || strings.HasPrefix(base+"/", rel+"/") {
			return true
		}
	}
	return inScope(item, rel+"/x")
}

func triggers(item *entries.Item, kind string) []entries.Trigger {
	var out []entries.Trigger
	for _, w := range item.Entry.When {
		if w.Type == kind && w.Match == "literal" && strings.TrimSpace(w.Pattern) != "" {
			out = append(out, w)
		}
	}
	return out
}

// recipeCommands are the commands a recipe runs: its command checks first,
// then commands quoted in backticks in its one-line form.
func recipeCommands(e *entries.Entry) []string {
	var out []string
	for _, c := range e.Checks {
		if c.Kind == "command" {
			if run, ok := c.Target["run"].(string); ok && run != "" {
				out = append(out, run)
			}
		}
	}
	if len(out) == 0 {
		for _, s := range backticked(e.OneLine) {
			if len(normalizeCommand(s)) >= 2 {
				out = append(out, s)
			}
		}
	}
	return out
}

var backtickRE = lazy("`([^`\n]{2,200})`")

func backticked(s string) []string {
	var out []string
	for _, m := range backtickRE().FindAllStringSubmatch(s, 8) {
		out = append(out, m[1])
	}
	return out
}

// promptWords are the build intents that bring a recipe to the first prompt.
var promptWordRE = lazy(`(?i)\b(test|tests|testing|build|lint|typecheck|type-check|format|migrate|deploy|bench|benchmark)\b`)

func completedResult(v toolView) bool {
	return !v.failed && !v.unconfirmedShell && v.output != nil && v.output.OK && !v.output.Interrupted && !v.output.Background
}

func completedTouch(v toolView) bool {
	// Spending a once-per-session reminder on an unfinished call hides it
	// when the agent actually reaches the file. A shell path alone proves
	// only what the command intended to do.
	return v.rel != "" && (v.name == contract.ToolRead || isEdit(v)) && completedResult(v)
}

// moments finds the candidates for one tool call in one snapshot.
func moments(v toolView, snap *entries.Snapshot, hintOK func(*entries.Item) bool, suppressed func(string, string) bool, broadLearned func(*entries.Entry) bool) []candidate {
	var out []candidate
	touched := completedTouch(v)
	readText := ""
	if v.name == contract.ToolRead && v.output != nil {
		readText = v.output.Text
		if len(readText) > 1<<20 {
			readText = readText[:1<<20]
		}
	}
	var failLines []string
	var local trialContext
	if v.failed && v.output != nil {
		failLines = failureLines(v.output.Text)
	}
	for i := range snap.Items {
		it := &snap.Items[i]
		if it.NeedsHintGate && (hintOK == nil || !hintOK(it)) {
			continue
		}
		e := it.Entry
		if e == nil || e.Unsupported() {
			continue
		}
		if e.FolderMirror() && markedHandIn(e) && e.Status == "active" && touched &&
			v.name == contract.ToolRead && strings.TrimSpace(readText) != "" && inScope(it, v.rel) {
			out = append(out, candidate{item: it, moment: momentAnchor, tier: tierFolder, rel: v.rel,
				anchorRelease: true, anchorPaths: []string{v.rel}})
			continue
		}
		if e.PackageNotice() {
			// A locator has value before a decision, never as an edit warning.
			if e.Status != "active" || !touched {
				continue
			}
			read := v.name == contract.ToolRead && strings.TrimSpace(readText) != ""
			if read && v.rel == e.Source.Ref || isEdit(v) && inScope(it, v.rel) {
				out = append(out, candidate{item: it, moment: momentAnchor, tier: tierFile, rel: v.rel, noticeDone: true})
			} else if read && inScope(it, v.rel) {
				out = append(out, candidate{item: it, moment: momentAnchor, tier: scopeTier(it, v.rel), rel: v.rel,
					noticeDone: strings.Contains(readText, e.Source.Ref) || e.Source.Quote != "" && strings.Contains(readText, e.Source.Quote),
					exempt:     true, anchorRelease: true, anchorPaths: []string{v.rel}})
			}
			continue
		}
		if e.RecentDecision() {
			if v.name == contract.ToolRead && i < len(v.focus) && v.focus[i] == laterRead &&
				scopeTier(it, v.rel) == tierFile && strings.TrimSpace(boundedText(readText, 16384)) != "" {
				continue
			}
			if e.Status == "active" && !v.subagent && touched && inScope(it, v.rel) &&
				(v.name != contract.ToolRead || recentReadApplies(it, v, readText, &local)) {
				out = append(out, candidate{item: it, moment: momentAnchor, tier: scopeTier(it, v.rel), rel: v.rel,
					exempt: true, anchorRelease: true, anchorPaths: []string{v.rel}})
			}
			continue
		}
		add := func(moment string, tier int, exempt, reserve bool) {
			out = append(out, candidate{item: it, moment: moment, tier: tier, exempt: exempt, reserve: reserve, rel: v.rel})
		}
		if e.Learned() {
			prose := false
			// A process rule (changelog, tests, commit or PR form) is about
			// handing work in, not about a file: hand-in and Stop give it.
			// Every other learned rule, repo-wide ones too, comes with the
			// first read or edit it governs.
			if touched && learnedProse(e) && !processRule(e) && inScope(it, v.rel) {
				prose = (len(e.When) == 0 || suppressed(v.project, e.ID)) &&
					(!e.LearnedTrial() || len(e.When) != 0 || scopeTier(it, v.rel) == tierFile ||
						!broadLearned(e) || trialApplies(e, v, readText, &local)) &&
					scopedReadApplies(it, v, readText, &local)
			}
			if touched && len(v.focus) > 0 {
				prose = v.focus.applies(i, it, v, prose, broadLearned)
			}
			// A test instruction's example can also appear in production code.
			// Its subject, the requested work and the successful read must agree.
			if prose {
				subject, _ := testInstruction(it)
				if subject != "" && (i >= len(v.focus) || v.focus[i] != testRead || !readsTest(v, subject)) {
					continue
				}
				requested := v.name == contract.ToolRead && i < len(v.focus) && v.focus[i] == actionRead
				out = append(out, candidate{
					item: it, requestedTest: subject != "", requestedAction: requested,
					matrixHint: v.name == contract.ToolRead && i < len(v.focus) && v.focus[i] == matrixRead,
					moment:     momentAnchor, tier: scopeTier(it, v.rel), rel: v.rel,
					exempt: true, anchorRelease: true, anchorPaths: []string{v.rel},
				})
			}
			// Past this point a learned entry reaches only the edit moments that carry its own proof: a decision's
			// rejected pattern coming back, or a procedure's `creates` role. One delivered as prose (no pattern, or a
			// pattern silenced as noisy) is done here.
			if prose || e.Kind != "decision" && e.Kind != "procedure" || !isEdit(v) {
				continue
			}
		}
		switch v.name {
		case contract.ToolRead:
			if v.checkout == "" || !inScope(it, v.rel) {
				continue
			}
			switch e.Kind {
			case "pitfall":
				add(momentRead, scopeTier(it, v.rel), true, false)
			case "rule":
				if snap.Patterns().Has(readText, it, "anti") {
					add(momentReadRisk, tierPattern, true, false)
				}
			}
		case contract.ToolEdit, contract.ToolWrite, contract.ToolPatch:
			if v.checkout == "" {
				continue
			}
			switch e.Kind {
			case "pitfall":
				if inScope(it, v.rel) && it.Generated {
					add(momentEdit, scopeTier(it, v.rel), false, false)
				}
			case "decision":
				if snap.Patterns().InEdit(v.added, it, "rejected") && (inScope(it, v.rel) || isManifest(v.rel)) {
					add(momentRejected, tierPattern, true, false)
				}
			case "procedure":
				if v.created && createsMatch(it, v.rel) {
					add(momentCreate, tierFile, false, false)
				} else if (momentRecipe(it, v.rel) || v.subagent && subagentFollowUp(it, v.rel)) && !broadLearned(e) {
					// A co-change or generator rule, at the first edit in its
					// area: "after changes in internal/ls, run ...".
					// A subagent's follow-up goes out whole: its one line says
					// what the repo does, not which file to add, and the subagent
					// gets this once with no later reminder before it hands back.
					out = append(out, followUpCandidate(it, v.rel, v.subagent))
				}
			}
		case contract.ToolShell:
			if v.checkout == "" {
				continue
			}
			// With no exit status, the whole signature in the output of a
			// command that doesn't just read or search files counts as the
			// failure: reading a log can show the error text without anything
			// failing.
			maybeFailed := v.failed || (v.unknown && !readsOrSearches(v.command))
			if maybeFailed && failLines == nil && v.output != nil {
				failLines = failureLines(v.output.Text)
			}
			if maybeFailed && e.Kind == "hint" && folderInScope(it, v.rel) {
				for _, t := range triggers(it, "anti") {
					if signatureMatches(failLines, t.Pattern) {
						add(momentFailure, tierPattern, true, true)
						break
					}
				}
			}
			if e.Kind == "recipe" && v.command != "" && folderInScope(it, v.rel) {
				for _, c := range recipeCommands(e) {
					if commandMatches(v.command, c) {
						add(momentCommand, tierCommand, false, false)
						break
					}
				}
			}
		}
	}
	return out
}

// A repository-wide trial about a named API needs a local reason to fire.
// A different read must leave the reminder available. A precise scope or
// explicit trigger supplies its own evidence. Only use text from this tool,
// never another file in a batch or an extra read of the working tree.
var trialSymbol = lazy(`^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$`)

// Only bind a suffix and a folder when the rule directly connects them.
// Do not combine unrelated paths or extensions mentioned in the same rule.
var trialFileTarget = lazy(`\x60(\.[\w-]+)\x60 +files? +(?:in|under|within) +\x60((?:[\w.@+-]+/)+)\x60`)

// Bounded evidence shared across trials on this tool view. Directory
// conditions use the read text alone, excluding paths and edit text.
type trialContext struct {
	readPairs map[[2]string]bool
	readBody  string
	phrases   map[[2]string]bool
	imports   map[string]bool
}

// A reviewed API may be written without backticks. Recognize lower camel
// case, snake case and explicit calls. A product name such as GitHub or a
// language such as TypeScript is not enough to narrow a general policy.
var recentAPI = lazy(`\b(?:[a-z][a-z0-9]+(?:[A-Z][a-z]|_[a-z])\w*|[A-Za-z]\w{2,}\()`)

// Don't spend a personal trial on the first unrelated file when the
// decision itself identifies a narrower subject. Explicit scopes, accepted
// decisions and general repository policies still apply at first touch.
func recentReadApplies(it *entries.Item, v toolView, readText string, local *trialContext) bool {
	e := it.Entry
	if it.Level != "personal" || !e.LearnedTrial() || e.Source.Type != "review" ||
		!repoWideScope(e) || len(e.When) != 0 || e.Practice != nil {
		return true
	}
	names := recentAPI().FindAllString(e.OneLine, -1)
	if len(names) == 0 {
		return true
	}
	if shift.DocumentationPath(v.rel) {
		readText = ""
	}
	for _, token := range names {
		name := strings.TrimSuffix(token, "(")
		if containsSymbol(v.rel, name) || containsSymbol(readText, name) {
			return true
		}
	}
	// Keep independent topic evidence (e.g. invoice totals). Remove the
	// API first so a partial identifier can't match through its word pairs.
	subject := recentAPI().ReplaceAllString(e.OneLine, ",")
	return trialApplies(&entries.Entry{OneLine: subject}, v, readText, local)
}

// A library name in prose can be a single word. Require both a direct
// instruction about that name and a matching import in the source window.
// Do not turn arbitrary capitalized words into triggers.
var trialLibrary = lazy(`^(?i:(?:(?:never|do not|don't|always|only) )?(?:introduce|use|prefer|avoid|import|add|replace)) ([A-Z][A-Za-z0-9_]{3,63})(?:[ ,;]|\.?$)`)
var trialImport = lazy(`(?m)^[ \t]*(?:use|using|import|from)[ \t]+([A-Z][A-Za-z0-9_]{3,63})(?:(?:[.\\]|::)[A-Za-z_]|[ \t]+(?:from|import)\b)`)

func trialApplies(e *entries.Entry, v toolView, readText string, local *trialContext) bool {
	// A manual or changelog describes code, including old examples. Its
	// path can itself be a target, but a mention is not a use of the API.
	if shift.DocumentationPath(v.rel) {
		readText, v.added, v.removed = "", "", ""
	}
	named := false
	fileTarget := strings.Contains(e.OneLine, "`.")
	for _, span := range backticked(e.OneLine) {
		// Build and release are common words in source files. For a
		// command with options, look for the actual invocation prefix.
		if prefix, _, ok := strings.Cut(span, " -"); ok && prefix != "" {
			named, fileTarget = true, false
			for _, text := range []string{readText, v.added, v.removed} {
				if containsSymbol(text, prefix) {
					return true
				}
			}
			continue
		}
		name, _, call := strings.Cut(span, "(")
		if len(name) < 3 || !trialSymbol().MatchString(name) || !call && !strings.ContainsAny(name, "_.ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
			continue
		}
		named = true
		fileTarget = fileTarget && !call && pathInText().FindString(name) == name
		for _, text := range []string{v.rel, readText, v.added, v.removed} {
			if containsSymbol(text, name) {
				return true
			}
		}
	}
	// A second filename (e.g. README.md) does not have to occur in a
	// matching file. A named API or command still needs its own evidence.
	if fileTarget {
		for _, target := range trialFileTarget().FindAllStringSubmatch(e.OneLine, 4) {
			named = true
			if strings.HasPrefix(v.rel, target[2]) && path.Ext(v.rel) == target[1] && path.Base(v.rel) != target[1] {
				return true
			}
		}
	}
	if named {
		return false
	}
	// Require neighboring terms in order. Never combine a path with
	// contents, or removed text with added text, to manufacture a match.
	// A package name in a manifest is weak topical evidence. Explicit
	// names and commands have already been checked above.
	if isManifest(v.rel) {
		readText, v.added, v.removed = "", "", ""
	}
	if m := trialLibrary().FindStringSubmatch(e.OneLine); m != nil {
		if local.imports == nil {
			local.imports = map[string]bool{}
			for _, text := range []string{readText, v.added, v.removed} {
				for _, hit := range trialImport().FindAllStringSubmatch(boundedText(text, 16384), 128) {
					local.imports[hit[1]] = true
				}
			}
		}
		if local.imports[m[1]] {
			return true
		}
	}
	if local.phrases == nil {
		local.phrases = map[[2]string]bool{}
		for _, text := range []string{v.rel, readText, v.added, v.removed} {
			for phrase := range rank.ConnectedPairs(boundedText(text, 16384)) {
				local.phrases[phrase] = true
			}
		}
	}
	for phrase := range rank.ConnectedPairs(e.OneLine) {
		// A constructor keyword and the first word of its type are weak
		// evidence on their own ("new tests" and "new TestClient()").
		if phrase[0] != "new" && local.phrases[phrase] {
			return true
		}
	}
	return false
}

// A conditional trial can cover one subject in a shared directory. A read
// of another subject should leave it available for a later read or edit.
// Inspect only the condition, never the recommendation after the comma.
var trialSubjectName = lazy(`\b(?:[A-Za-z]\w*[a-z][A-Z][a-z]\w*|[A-Za-z]\w*_[a-z]\w*)\b`)

// Outside a quoted path, a closing parenthesis ends a call before
// division. Keep the call visible even without spaces around the slash.
var trialSubjectPath = lazy(`(?:[\x60"'][^\s\x60"']*|[^\s\x60"')]*)[/\\][^\s\x60"']+`)

// A file kind or standalone language in "When writing TypeScript" applies
// throughout the folder. Keep explicitly quoted API names as subjects.
var trialFileKind = lazy(`^When writing [A-Z][A-Za-z0-9+#.-]*$|\b[A-Z][A-Za-z0-9_+#.-]* (?:source )?(?:files?|code)\b`)

var reviewVariable = lazy("\x60([A-Z][A-Z0-9]*_[A-Z0-9_]+)\x60 (?i:environment variable|env var)\\b")

func scopedReadApplies(it *entries.Item, v toolView, readText string, local *trialContext) bool {
	e := it.Entry
	if it.Level != "personal" || e.Status != "active" ||
		e.Source.Type != "review" || !e.LearnedTrial() || len(e.When) != 0 || e.Practice != nil || it.HasPractice ||
		scopeTier(it, v.rel) == tierFile {
		return true
	}
	// A directory may contain many unrelated configuration options.
	// A prefix of a quoted environment variable in the task or the
	// tool output cannot identify the variable. Leave the trial for
	// a window that actually names it. A removal counts too.
	if e.Kind == "decision" && !strings.HasPrefix(e.OneLine, "When ") {
		if names := reviewVariable().FindAllStringSubmatch(e.OneLine, 2); len(names) == 1 {
			name := names[0][1]
			if isEdit(v) && (v.added != "" || v.removed != "") {
				return containsSymbol(v.added, name) || containsSymbol(v.removed, name)
			}
			if v.name == contract.ToolRead && readText != "" {
				return containsSymbol(boundedText(readText, 16384), name)
			}
		}
	}
	if v.name != contract.ToolRead {
		return true
	}
	condition, _, ok := strings.Cut(e.OneLine, ", ")
	if !ok || !strings.HasPrefix(condition, "When ") || strings.Count(condition, "`")%2 != 0 {
		return true
	}
	folder := false
	for _, glob := range e.Scope {
		if dir, ok := strings.CutSuffix(glob, "/**"); ok && strings.HasPrefix(v.rel, dir+"/") {
			folder = true
			break
		}
	}
	if !folder {
		return true
	}
	// Paths in the note, the tool and imports are not independent evidence.
	condition = trialSubjectPath().ReplaceAllString(condition, ",")
	condition = trialFileKind().ReplaceAllString(condition, ",")
	if local.readPairs == nil {
		local.readPairs = map[[2]string]bool{}
		if !shift.DocumentationPath(v.rel) {
			local.readBody = trialSubjectPath().ReplaceAllString(boundedText(readText, 16384), ",")
			for pair := range rank.ConnectedPairs(local.readBody) {
				local.readPairs[pair] = true
			}
		}
	}
	names := trialSubjectName().FindAllString(condition, -1)
	if len(names) != 0 {
		for _, name := range names {
			if containsSymbol(local.readBody, name) {
				return true
			}
		}
		return false
	}
	// Stay with first touch when the clause gives no specific subject.
	specific := false
	for pair := range rank.ConnectedPairs(condition) {
		if genericTrialTerm(pair[0]) || genericTrialTerm(pair[1]) {
			continue
		}
		specific = true
		if local.readPairs[pair] {
			return true
		}
	}
	return !specific
}

// ConnectedPairs emits stems, including chang for changing and updat for updating.
func genericTrialTerm(word string) bool {
	switch word {
	case "add", "adding", "chang", "check", "edit", "fix", "fixing", "modify", "touch", "updat", "writ",
		"any", "code", "file", "new", "exist", "other", "folder", "directori", "directory":
		return true
	}
	return false
}

func containsSymbol(text, name string) bool {
	for offset := 0; name != "" && offset < len(text); {
		i := strings.Index(text[offset:], name)
		if i < 0 {
			break
		}
		i += offset
		before, _ := utf8.DecodeLastRuneInString(text[:i])
		after, _ := utf8.DecodeRuneInString(text[i+len(name):])
		if !identifierRune(before) && !identifierRune(after) {
			return true
		}
		offset = i + len(name)
	}
	return false
}

func learnedProse(e *entries.Entry) bool {
	if e.Status != "active" {
		return false
	}
	switch e.Kind {
	case "rule", "decision", "pitfall", "procedure":
		return true
	default:
		return false
	}
}

// A typed prompt that names a rejected option brings its decision; one that
// asks to test or build brings the matching recipe.
func promptMoments(text string, snap *entries.Snapshot) []candidate {
	var out []candidate
	if len(text) > 32*1024 {
		text = text[:32*1024]
	}
	intents := map[string]bool{}
	for _, m := range promptWordRE().FindAllString(text, 16) {
		intents[stem(strings.ToLower(m))] = true
	}
	for i := range snap.Items {
		it := &snap.Items[i]
		if it.Entry == nil || it.Entry.Unsupported() || it.NeedsHintGate || it.Entry.Learned() {
			continue
		}
		switch it.Entry.Kind {
		case "decision":
			for _, t := range triggers(it, "rejected") {
				if len(t.Pattern) >= 3 && wordIn(text, t.Pattern) {
					out = append(out, candidate{item: it, moment: momentPrompt, tier: tierPattern, exempt: true, pointer: true})
					break
				}
			}
		case "recipe":
			if len(intents) == 0 {
				continue
			}
			for _, c := range recipeCommands(it.Entry) {
				w := normalizeCommand(c)
				hit := false
				for _, part := range w[1:] {
					for _, piece := range strings.FieldsFunc(strings.ToLower(part), func(r rune) bool { return r == ':' || r == '-' || r == '_' || r == '/' }) {
						if intents[stem(piece)] {
							hit = true
						}
					}
				}
				if hit {
					out = append(out, candidate{item: it, moment: momentPrompt, tier: tierPrompt, pointer: true})
					break
				}
			}
		}
	}
	return promoteRootRecipes(out, text, intents)
}

// promoteRootRecipes keeps one recipe when the prompt asks to test or build.
// A single match is that recipe. Several matches keep the root `test` or
// `build` script (scope `**`) and drop the others, unless the prompt writes
// their command. Two root scripts for the same intent are not guessed.
func promoteRootRecipes(out []candidate, text string, intents map[string]bool) []candidate {
	var recipeIndexes []int
	for i, c := range out {
		if c.item.Entry.Kind == "recipe" {
			recipeIndexes = append(recipeIndexes, i)
		}
	}
	if len(recipeIndexes) == 1 {
		out[recipeIndexes[0]].tier = tierCommand
		return out
	}
	if len(recipeIndexes) == 0 {
		return out
	}
	promoted := map[int]bool{}
	for _, intent := range []string{"test", "build"} {
		if !intents[intent] {
			continue
		}
		match := -1
		for _, i := range recipeIndexes {
			e := out[i].item.Entry
			if recipeScriptName(e) == intent && repoWideScope(e) {
				if match >= 0 {
					match = -1
					break
				}
				match = i
			}
		}
		if match >= 0 {
			promoted[match] = true
		}
	}
	if len(promoted) == 0 {
		return out
	}
	kept := make([]candidate, 0, len(out))
	for i, c := range out {
		if c.item.Entry.Kind != "recipe" {
			kept = append(kept, c)
			continue
		}
		if promoted[i] {
			c.tier = tierCommand
			kept = append(kept, c)
			continue
		}
		if promptAnchored(c.item, text) {
			kept = append(kept, c)
		}
	}
	return kept
}

func recipeScriptName(e *entries.Entry) string {
	for _, c := range recipeCommands(e) {
		if _, script := scriptOf(commandWords(c)); script != "" {
			return strings.ToLower(script)
		}
	}
	return ""
}

func repoWideScope(e *entries.Entry) bool {
	if e == nil || len(e.Scope) == 0 {
		return false
	}
	for _, s := range e.Scope {
		if s != "**" && s != "**/*" && s != "*" {
			return false
		}
	}
	return true
}

func stem(w string) string {
	switch w {
	case "tests", "testing":
		return "test"
	case "type-check":
		return "typecheck"
	case "benchmark":
		return "bench"
	}
	return w
}

func wordIn(text, word string) bool {
	re, err := regexp.Compile(`(?i)(^|[^A-Za-z0-9_])` + regexp.QuoteMeta(word) + `($|[^A-Za-z0-9_])`)
	return err == nil && re.MatchString(text)
}

// promptAnchored: the prompt names the entry exactly, not just shares words
// with it: one of its `when:` patterns (a rejected option, an error string, a
// pattern the person pasted), one of its commands written out, or a file in
// its scope (unless the scope is the whole repo; a pitfall waits for the
// file's first read, where it always fires). Word overlap alone (BM25) never
// sends anything at prompt time; it only filters these.
func promptAnchored(it *entries.Item, text string) bool {
	if it == nil || it.Entry == nil {
		return false
	}
	if it.Entry.Kind != "pitfall" && narrowScope(it.Entry) {
		for _, p := range promptPathRE().FindAllString(text, 16) {
			if inScope(it, strings.TrimPrefix(p, "./")) {
				return true
			}
		}
	}
	for _, w := range it.Entry.When {
		if w.Type == "file" || w.Match != "literal" || len(strings.TrimSpace(w.Pattern)) < 3 || w.Type == "creates" {
			continue
		}
		if isWordLike(w.Pattern) {
			if wordIn(text, w.Pattern) {
				return true
			}
		} else if strings.Contains(text, w.Pattern) {
			return true
		}
	}
	prompt := " " + strings.Join(normalizeCommand(text), " ") + " "
	for _, c := range recipeCommands(it.Entry) {
		if w := normalizeCommand(c); len(w) >= 2 && strings.Contains(prompt, " "+strings.Join(w, " ")+" ") {
			return true
		}
	}
	return false
}

var promptPathRE = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?:\.?/)?(?:[A-Za-z0-9_.@-]+/)+[A-Za-z0-9_.@-]+|[A-Za-z0-9_-]+\.[A-Za-z][A-Za-z0-9]{0,5}`)
})

func narrowScope(e *entries.Entry) bool {
	for _, s := range e.Scope {
		if s != "**" && s != "" {
			return true
		}
	}
	return false
}

func isWordLike(p string) bool {
	for _, r := range p {
		if !(r == '_' || r == '-' || r == '.' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			return false
		}
	}
	return true
}

var manifests = map[string]bool{"package.json": true, "go.mod": true, "Cargo.toml": true, "pyproject.toml": true, "requirements.txt": true, "Gemfile": true, "pom.xml": true, "build.gradle": true, "composer.json": true}

func isManifest(rel string) bool { return manifests[path.Base(rel)] }

// createsMatch uses `when: creates` globs when the procedure has them, else
// its scope.
// momentRecipe: a procedure tied to an area, not to new files, fires at an
// edit inside that area. Repo-wide procedures belong to the start brief.
func momentRecipe(it *entries.Item, rel string) bool {
	for _, w := range it.Entry.When {
		// A required file is checked once, at Stop, not on every edit in scope.
		if w.Type == "creates" || w.Type == "file" {
			return false
		}
	}
	for _, s := range it.Entry.Scope {
		if s == "**" || s == "**/*" || s == "*" {
			return false
		}
	}
	return inScope(it, rel)
}

// subagentFollowUp: a file to add in the same turn, at a subagent's first
// edit in the rule's area. The main agent's Stop checks it only once the
// subagent has handed back, and a subagent gets no prompt that could bring
// it up. The main agent keeps the Stop check alone.
func subagentFollowUp(it *entries.Item, rel string) bool {
	file := false
	for _, w := range it.Entry.When {
		file = file || w.Type == "file" && strings.TrimSpace(w.Pattern) != ""
	}
	return file && !repoWideScope(it.Entry) && inScope(it, rel)
}

// followUpCandidate is the edit moment of a co-change rule or of a subagent's
// follow-up. The follow-up is exempt from the budget: a subagent's main lane
// is a tenth of 600 tokens, so one recipe given earlier left no room for it,
// and a follow-up held back never comes again before the hand-back.
func followUpCandidate(it *entries.Item, rel string, subagent bool) candidate {
	recipe := momentRecipe(it, rel)
	return candidate{item: it, moment: momentEdit, tier: scopeTier(it, rel), rel: rel, lineOnly: recipe,
		exempt: subagent && !recipe && subagentFollowUp(it, rel)}
}

func createsMatch(it *entries.Item, rel string) bool {
	// A follow-up names a file to add. It is not a co-change on the new file.
	file, creates := false, false
	for _, w := range it.Entry.When {
		if strings.TrimSpace(w.Pattern) == "" {
			continue
		}
		if w.Type == "file" {
			file = true
		}
		if w.Type == "creates" {
			creates = true
		}
	}
	if file && !creates {
		return false
	}
	ts := triggers(it, "creates")
	if len(ts) == 0 {
		for _, w := range it.Entry.When {
			if w.Type == "creates" && strings.TrimSpace(w.Pattern) != "" {
				ts = append(ts, w)
			}
		}
	}
	if len(ts) == 0 {
		return inScope(it, rel)
	}
	for _, t := range ts {
		if re, err := index.CompileGlob(t.Pattern); err == nil && re.MatchString(rel) {
			return true
		}
	}
	return false
}
