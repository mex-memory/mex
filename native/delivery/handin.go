package delivery

// Process rules are shown when work is handed in: a commit, a push, a pull
// request, or Stop after the session changed files. Once per rule per epoch.
// On a host whose pre-tool hook can deny, a strong rule stops the command
// once, so the reminder is seen before the commit. A trial is only context.
// Stop adds the reminder and does not block. File follow-ups stay behind
// MEX_LEARNED_FOLLOWUPS; this path is on without that switch.
//
// The hook does not run git. A rule is skipped when the session already
// touched every path it names, or already ran every command it names.
// A rule is marked shown only when its text was delivered. Extra strong
// rules stay due and are shown as context at the next hand-in or at Stop.
// The same command is not stopped a second time to reveal them.

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/scope"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
)

const (
	handInMax   = 8
	handInBytes = 2400
	handInIntro = "Before you hand this in:"
	handInAgain = "Run the command again when done or if it does not apply."
)

// Older entries may have no hand-in marker. Require a contribution step or
// artifact, since code also has branches, tags and versions. Kept in sync
// with practice.ts by the shared hand-in fixtures.
var processArtifact = lazy(`(?i)\b(?:changelogs?|towncrier|news (?:entry|fragment)s?|release[- ]notes|commit[- ]messages?|conventional commits?|semantic versioning|(?:version|release) bumps?|bump (?:the )?version|(?:CI|status) checks?|contributor licen[cs]e agreement|DCO|sign[- ]off)\b`)
var processSubmission = lazy(`(?i)\b(?:pull[- ]requests?|pull_request_template|PR[- ](?:titles?|descriptions?|text|bod(?:y|ies)|templates?)|(?:open|submit|target|send|file|merge|for|in|on|of|with|against|the|your|each|every) (?:[\w-]+ ){0,2}PRs?|PRs? (?:to|from|against|in|must|should))\b`)
var processBranch = lazy(`(?i)\b(?:target|base|head|release|default|stable|main|master|next|develop|trunk|contribution|feature|work|maintenance|maintained|upstream|[\w-]+/[\w.-]*|v\d[\w.-]*)\x60? branch(?:es)?\b|\bbranch (?:names?|naming|from)\b`)
var processStep = lazy(`(?i)\b(?:(?:cut(?:ting)?|tag(?:ging)?|publish(?:ing)?|prepar(?:e|ing)) (?:an? |the |each |every )?release|git (?:commit|push|tag|rebase|merge)|(?:squash|rebase|sign) (?:your |the |all )?commits?|before (?:committing|pushing|merging|(?:you )?(?:commit|push|merge))|(?:never|do not|don't) commit (?:the |any )?(?:generated|built|local|temporary|lockfiles?|\.env|secrets?|credentials?))\b`)
var processCodeAction = lazy(`(?i)^(?:(?:never|always|only|do not|don't) )?(?:parse|serialize|deserialize|encode|decode|render|cache|store|search|query|list|look up|before (?:coding|contributing|implementing|starting))\b`)

var pathInText = lazy(`(?:[\w.@+-]+/)+[\w.@*+-]+|\b[\w.@+-]+\.(?:md|mdx|txt|json|ya?ml|toml)\b`)

// HandIn is the pre-tool or Stop reminder. A strong rule denies a hand-in
// command once when env.CanDeny is set. Anything else is context. NoContext
// means this host will not show the text, so the rule stays unshown.
func HandIn(ev contract.Event, env Environment) contract.Reply {
	if env.NoContext || env.fault("hand-in") {
		return contract.Reply{}
	}
	if !handInEvent(ev) {
		return contract.Reply{}
	}
	if ev.ProjectID == "" || ev.Checkout == "" || env.RecordDirectory == "" {
		return contract.Reply{}
	}
	files := changedFiles(ev.Checkout, env.Changed)
	if len(files) == 0 {
		return contract.Reply{}
	}
	light, err := entries.LoadLight(env.RecordDirectory, env.Home, ev.ProjectID, ev.Checkout)
	if err != nil {
		env.fail("hand-in", err)
		return contract.Reply{}
	}
	broad := entries.BroadLearned(nil)
	var pending []*entries.Item
	for i := range light.Items {
		it := &light.Items[i]
		if it.NeedsHintGate || !processRule(it.Entry) || !ruleApplies(it, files, broad) {
			continue
		}
		pending = append(pending, it)
	}
	if len(pending) == 0 {
		return contract.Reply{}
	}
	sort.Slice(pending, func(i, j int) bool { return pending[i].Entry.ID < pending[j].Entry.ID })
	h, err := record.OpenHooks(record.Location{Directory: env.RecordDirectory, Hooks: filepath.Join(env.RecordDirectory, "hooks.db")})
	if err != nil {
		env.fail("hand-in", err)
		return contract.Reply{}
	}
	defer h.Close()
	epoch, knownEpoch, err := h.CurrentEpoch(ev.SessionID, ev.AgentID)
	if err != nil {
		env.fail("hand-in", err)
		return contract.Reply{}
	}
	stateFile := bumpStatePath(env.RecordDirectory, ev)
	state := loadBumpState(stateFile, epoch.Number)
	var fresh, already []*entries.Item
	for _, it := range pending {
		if state.HandIn[it.Entry.ID] {
			already = append(already, it)
		} else {
			fresh = append(fresh, it)
		}
	}
	// The next commit is scored even when every reminder was already shown.
	if len(fresh) == 0 && (ev.Kind != contract.PreTool || len(already) == 0) {
		return contract.Reply{}
	}
	full, err := entries.Load(env.RecordDirectory, env.Home, ev.ProjectID, ev.Checkout)
	if err != nil {
		env.fail("hand-in", err)
		return contract.Reply{}
	}
	byID := map[[2]string]*entries.Item{}
	for i := range full.Items {
		item := &full.Items[i]
		byID[[2]string{item.Level, item.Entry.ID}] = item
	}
	followed := func(it *entries.Item) bool {
		item := byID[[2]string{it.Level, it.Entry.ID}]
		return item != nil && item.Hash == it.Hash && item.Entry.PracticeFollowed()
	}
	// Context from unchecked rules must leave room for followed rules.
	sort.SliceStable(fresh, func(i, j int) bool { return followed(fresh[i]) && !followed(fresh[j]) })
	noise := noiseReader{directory: env.RecordDirectory}
	defer noise.close()
	retirements := entries.Retirements{Directory: env.RecordDirectory}
	defer retirements.Close()
	senv := &shapeEnv{recordDirectory: env.RecordDirectory, project: ev.ProjectID, checkout: ev.Checkout, hooks: h}
	defer senv.close()
	var commands []string
	commandsLoaded := false
	loadCommands := func() []string {
		if commandsLoaded {
			return commands
		}
		commandsLoaded = true
		rows, err := h.JournalRows(ev.SessionID, 256)
		if err != nil {
			return commands
		}
		for _, row := range rows {
			if row.Kind == "command" && row.Text != "" {
				commands = append(commands, row.Text)
			}
		}
		return commands
	}
	var contextBlocks, denyBlocks []string
	// The rule behind each block, in the same order, so a block can be dropped
	// when another hook process shows or stops it first.
	var contextIDs []string
	var denied []*entries.Item
	contextUsed := len(handInIntro)
	// The closing line is part of the deny, so it has to fit with the rules.
	denyUsed := len(handInIntro) + len(handInAgain) + 2
	marked := false
	heldBack := 0
	trialShown := false
	// Stop stays a note. A command already stopped this epoch is not stopped
	// again; rules whose text did not fit are shown later as context.
	stopNow := ev.Kind == contract.PreTool && env.CanDeny && !state.HandInDenied
	for _, it := range fresh {
		if !retirements.Allows(ev.ProjectID, ev.Checkout, it) || noise.suppressed(ev.ProjectID, it.Entry.ID) {
			continue
		}
		item := byID[[2]string{it.Level, it.Entry.ID}]
		if item == nil || item.Hash != it.Hash || !handInPractice(item.Entry) {
			continue
		}
		// A batch of tentative process advice can drown out the actual
		// obligation. Leave further trials due for a later hand-in.
		if trialShown && item.Entry.LearnedTrial() {
			continue
		}
		if !item.Entry.Learned() {
			verdict, ok, err := h.VerdictOf(ev.ProjectID, ev.Checkout, it.Entry.ID)
			if err != nil || !ok || verdict.Verdict != held {
				continue
			}
		}
		// A learned rule is decided in shape, as on every other channel.
		shaped := shape(candidate{item: item, rel: files[0]}, held, senv)
		if shaped.action != "given" {
			continue
		}
		text := handInText(item)
		if text == "" {
			continue
		}
		// The source line is ours. Only the claim and the fix can show the obligation was met.
		obligation := obligationText(item)
		met, hasCommand := obligationMet(obligation, files, nil)
		if !met && hasCommand {
			met, _ = obligationMet(obligation, files, loadCommands())
		}
		if met {
			state.HandIn[it.Entry.ID] = true
			marked = true
			continue
		}
		stopping := stopNow && handInStops(item)
		room := handInMax - len(contextBlocks) - len(denyBlocks)
		if stopping {
			// Leave the rule due. Its text arrives at the next hand-in or at
			// Stop, and this command is not stopped again to carry it.
			if room <= 0 || denyUsed+len(text)+2 > handInBytes {
				if len(denyBlocks) > 0 {
					heldBack++
				}
				continue
			}
			denyBlocks = append(denyBlocks, text)
			denied = append(denied, item)
			denyUsed += len(text) + 2
		} else if room <= 0 || contextUsed+len(text)+2 > handInBytes {
			continue
		} else {
			contextBlocks = append(contextBlocks, text)
			trialShown = trialShown || item.Entry.LearnedTrial()
			contextIDs = append(contextIDs, it.Entry.ID)
			contextUsed += len(text) + 2
		}
		state.HandIn[it.Entry.ID] = true
		marked = true
	}
	// Score only a command that is allowed through. A deny means it did not run.
	if ev.Kind == contract.PreTool && len(denyBlocks) == 0 && len(already) > 0 {
		scoreHandInRepeats(h, ev, env, already, byID, files, loadCommands)
	}
	if !marked {
		return contract.Reply{}
	}
	// Two hook processes can reach this point for the same command. What is
	// shown, and the one stop, are claimed in the state file under its lock,
	// so a rule is shown once and a command is stopped once.
	var deniedIDs []string
	for _, it := range denied {
		deniedIDs = append(deniedIDs, it.Entry.ID)
	}
	if handInDecided != nil {
		handInDecided()
	}
	won, err := state.claimHandIn(stateFile, contextIDs, deniedIDs)
	if err != nil {
		env.fail("hand-in", err)
		return contract.Reply{}
	}
	contextBlocks = keepClaimed(contextBlocks, contextIDs, won.context)
	denyBlocks = keepClaimed(denyBlocks, deniedIDs, won.denied)
	denied = claimedItems(denied, won.denied)
	if len(denyBlocks) > 0 && heldBack > 0 {
		extra := fmt.Sprintf("%d more.", heldBack)
		if len(contextBlocks)+len(denyBlocks) < handInMax && denyUsed+len(extra)+2 <= handInBytes {
			denyBlocks = append(denyBlocks, extra)
		}
	}
	if len(denied) > 0 {
		handInReceipts(h, ev, env, epoch.Number, knownEpoch, denied, files)
	}
	var reply contract.Reply
	if len(contextBlocks) > 0 {
		reply.Context = handInIntro + "\n\n" + strings.Join(contextBlocks, "\n\n")
	}
	if len(denyBlocks) > 0 {
		reply.Decision = contract.Deny
		reply.Reason = handInIntro + "\n\n" + strings.Join(denyBlocks, "\n\n") + "\n\n" + handInAgain
	}
	return reply
}

// handInStops is a process rule strong enough to stop a commit once.
// A trial never is: learning has not confirmed it, so it stays a reminder.
// Mined evidence stops only with a complete check, the same bar as an edit.
func handInStops(it *entries.Item) bool {
	if it == nil || it.Entry == nil || !it.Entry.PracticeFollowed() {
		return false
	}
	e := it.Entry
	if strings.HasPrefix(e.Source.Label, "Learned, trial. ") {
		return false
	}
	if strongEvidence[e.Evidence] {
		return true
	}
	return e.Evidence == "mined" && completeCheck(it)
}

func handInEvent(ev contract.Event) bool {
	if ev.Kind == contract.Stop {
		return true
	}
	return ev.Kind == contract.PreTool && ev.Tool != nil && ev.Tool.Name == contract.ToolShell && shellparse.HandsIn(ev.Tool.Input.Command)
}

func changedFiles(checkout string, lines ChangedLines) []string {
	if len(lines) == 0 {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for path := range lines {
		rel := path
		if r, ok := capture.EditPath(checkout, path); ok {
			rel = r
		} else if filepath.IsAbs(path) {
			continue
		}
		rel = strings.TrimPrefix(filepath.ToSlash(rel), "./")
		if rel == "" || strings.Contains(rel, "..") || seen[rel] {
			continue
		}
		seen[rel] = true
		out = append(out, rel)
	}
	sort.Strings(out)
	return out
}

// Unchecked practice can inform hand-in when the entry's other checks hold.
// A version pin needs positive evidence from the team's current practice.
func handInPractice(e *entries.Entry) bool {
	return e.PracticeFollowed() || !e.VersionPinned() && (e.Practice == nil || e.Practice.Verdict == "unchecked")
}

func processRule(e *entries.Entry) bool {
	if e == nil || !e.Learned() {
		return false
	}
	if markedHandIn(e) {
		return true
	}
	if (e.Kind != "rule" && e.Kind != "decision" && e.Kind != "procedure") || codePattern(e) {
		return false
	}
	line := e.OneLine
	return !processCodeAction().MatchString(line) && (processArtifact().MatchString(line) ||
		processSubmission().MatchString(line) || processBranch().MatchString(line) || processStep().MatchString(line))
}

func markedHandIn(e *entries.Entry) bool {
	for _, trigger := range e.When {
		if trigger.Type == "hand-in" {
			return true
		}
	}
	return false
}

func codePattern(e *entries.Entry) bool {
	for _, trigger := range e.When {
		switch trigger.Type {
		case "anti", "required", "rejected", "creates":
			return true
		}
	}
	return false
}

func ruleApplies(it *entries.Item, files []string, broad func(*entries.Entry) bool) bool {
	if broad(it.Entry) {
		return len(files) > 0
	}
	for _, file := range files {
		if inScope(it, file) {
			return true
		}
	}
	return false
}

func handInText(it *entries.Item) string {
	e := it.Entry
	claim := strings.TrimSpace(e.OneLine)
	if claim == "" {
		return ""
	}
	var b strings.Builder
	b.WriteString(e.ReviewQualifier())
	b.WriteString(claim)
	if e.Fix != nil {
		if fix := bumpFix(e.Fix, 600); fix != "" {
			b.WriteString(fix)
		}
	}
	label := strings.TrimPrefix(e.Source.Label, "Learned, trial. ")
	trial := ""
	if label != e.Source.Label {
		trial = " (learned, trial)"
	}
	if e.PracticeFollowed() {
		fmt.Fprintf(&b, "\nFollowed in %d of the team's last %d matching pull requests.", *e.Practice.Follows, *e.Practice.Newest)
	}
	fmt.Fprintf(&b, "\nLearned from %s%s · `mex recall %s`", learnedEvidence(label), trial, e.ID)
	ref := strings.TrimSpace(e.Source.Ref)
	if strings.HasPrefix(ref, "https://") && !strings.ContainsAny(ref, " \t\n") {
		fmt.Fprintf(&b, " · %s", ref)
	}
	return b.String()
}

func namedObligations(text string) (paths, commands []string) {
	seenPath, seenCommand := map[string]bool{}, map[string]bool{}
	addPath := func(path string) {
		path = strings.Trim(strings.TrimSpace(path), "`")
		path = strings.TrimPrefix(path, "./")
		if path == "" || seenPath[path] {
			return
		}
		seenPath[path] = true
		paths = append(paths, path)
	}
	addCommand := func(command string) {
		command = strings.TrimSpace(command)
		if command == "" || seenCommand[command] {
			return
		}
		seenCommand[command] = true
		commands = append(commands, command)
	}
	parts := strings.Split(text, "`")
	for i := 1; i < len(parts); i += 2 {
		span := strings.TrimSpace(parts[i])
		if span == "" || strings.Contains(span, "\n") || len(span) > 160 {
			continue
		}
		switch {
		case looksLikePath(span):
			addPath(span)
		case looksLikeCommand(span):
			addCommand(span)
		}
	}
	for _, match := range pathInText().FindAllString(text, 8) {
		if looksLikePath(match) {
			addPath(match)
		}
	}
	return paths, commands
}

func looksLikePath(span string) bool {
	if span == "" || strings.ContainsAny(span, " \t\n") {
		return false
	}
	if strings.Contains(span, "/") || strings.HasSuffix(span, "/") {
		return true
	}
	return strings.Contains(span, ".") && pathInText().MatchString(span)
}

func looksLikeCommand(span string) bool {
	if strings.Contains(span, "/") && !strings.Contains(span, " ") {
		return false
	}
	fields := strings.Fields(span)
	if len(fields) == 0 || len(fields) > 8 {
		return false
	}
	switch strings.ToLower(fields[0]) {
	case "git", "gh", "glab", "npm", "pnpm", "yarn", "bun", "go", "pytest", "cargo", "make", "mvn", "gradle", "python", "node", "deno", "just", "tox":
		return true
	}
	return false
}

// obligationMet is true when every named path was touched, or, when the rule
// names no path, every named command already ran. A rule that names neither
// cannot be seen as followed.
func obligationMet(text string, files, commands []string) (met bool, hasCommand bool) {
	paths, cmds := namedObligations(text)
	hasCommand = len(cmds) > 0
	if len(paths) == 0 && len(cmds) == 0 {
		return false, false
	}
	if len(paths) > 0 {
		for _, path := range paths {
			if !pathTouched(path, files) {
				return false, hasCommand
			}
		}
		return true, hasCommand
	}
	if len(commands) == 0 {
		return false, true
	}
	for _, command := range cmds {
		if !commandRan(command, commands) {
			return false, true
		}
	}
	return true, true
}

func pathTouched(named string, files []string) bool {
	named = strings.TrimSuffix(strings.TrimPrefix(named, "./"), "/")
	if strings.Contains(named, "*") {
		re, err := scope.CompileGlob(named)
		if err != nil {
			return false
		}
		for _, file := range files {
			if re.MatchString(file) {
				return true
			}
		}
		return false
	}
	for _, file := range files {
		if file == named || strings.HasPrefix(file, named+"/") {
			return true
		}
	}
	return false
}

func obligationText(it *entries.Item) string {
	if it == nil || it.Entry == nil {
		return ""
	}
	text := strings.TrimSpace(it.Entry.OneLine)
	if it.Entry.Fix != nil {
		text += "\n" + it.Entry.Fix.Path + "\n" + it.Entry.Fix.Snippet
	}
	return text
}

// handInPath is a file the rule applied to. The ledger needs a path on the
// receipt; the next commit is scored from the obligation, not from an edit.
func handInPath(it *entries.Item, files []string) string {
	for _, file := range files {
		if inScope(it, file) {
			return file
		}
	}
	if len(files) > 0 {
		return files[0]
	}
	return ""
}

func handInReceipts(h *record.Hooks, ev contract.Event, env Environment, epoch int, known bool, rules []*entries.Item, files []string) {
	if h == nil || len(rules) == 0 {
		return
	}
	var expected *int
	if known {
		n := epoch
		expected = &n
	}
	req := record.DeliveryRequest{
		Session: record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout},
		AgentID: ev.AgentID, Now: env.Now, ExpectedEpoch: expected,
	}
	for _, it := range rules {
		if it == nil || it.Entry == nil || !it.Entry.Learned() {
			continue
		}
		path := handInPath(it, files)
		if path == "" || len(path) > 384 {
			continue
		}
		req.Candidates = append(req.Candidates, record.DeliveryCandidate{
			EntryID: it.Entry.ID, Moment: "hand-in", Form: "one-line", Action: "given",
			Kind: it.Entry.Kind, Level: it.Level, Mode: "on", Exempt: true, Resend: true,
			EntryHash: it.Hash, RulePath: path,
		})
	}
	if len(req.Candidates) == 0 {
		return
	}
	_, _ = h.CheckAndMark(req)
}

// scoreHandInRepeats records the next hand-in command after a stop. Met is
// heeded. Unmet is ignored. A rule with no visible path or command stays
// unresolved: the hook cannot see whether it was done.
func scoreHandInRepeats(h *record.Hooks, ev contract.Event, env Environment, shown []*entries.Item, byID map[[2]string]*entries.Item, files []string, commands func() []string) {
	if h == nil || len(shown) == 0 {
		return
	}
	rows, err := h.UnscoredHandIn(ev.SessionID, ev.AgentID, ev.ProjectID, ev.Checkout)
	if err != nil || len(rows) == 0 {
		return
	}
	shownByID := map[string]*entries.Item{}
	for _, it := range shown {
		if it != nil && it.Entry != nil {
			shownByID[it.Entry.ID] = it
		}
	}
	var probes []record.FollowupObservation
	for _, row := range rows {
		light := shownByID[row.EntryID]
		if light == nil {
			continue
		}
		item := byID[[2]string{light.Level, light.Entry.ID}]
		if item == nil || item.Entry == nil || item.Hash != light.Hash || row.EntryHash != item.Hash {
			continue
		}
		text := obligationText(item)
		paths, cmds := namedObligations(text)
		if len(paths) == 0 && len(cmds) == 0 {
			continue
		}
		met, hasCommand := obligationMet(text, files, nil)
		if !met && hasCommand && commands != nil {
			met, _ = obligationMet(text, files, commands())
		}
		kind := "missed"
		if met {
			kind = "followed"
		}
		probes = append(probes, record.FollowupObservation{EntryID: item.Entry.ID, ReceiptID: row.ID, Kind: kind})
	}
	if len(probes) == 0 {
		return
	}
	_, _ = h.CheckAndMark(record.DeliveryRequest{
		Session: record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout},
		AgentID: ev.AgentID, Now: env.Now, Probes: probes,
	})
}

func commandRan(want string, commands []string) bool {
	want = strings.Join(strings.Fields(want), " ")
	if want == "" {
		return false
	}
	for _, command := range commands {
		if strings.Contains(strings.Join(strings.Fields(command), " "), want) {
			return true
		}
	}
	return false
}
