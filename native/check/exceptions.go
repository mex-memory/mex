package check

import (
	"path"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/index"
	pathscope "github.com/mex-memory/mex/native/internal/scope"
)

const (
	exceptionFiles        = 32        // property declarations inspected for one claim
	exceptionModules      = 4         // local modules followed from one scoped file
	exceptionModuleBytes  = 256 << 10 // a service can exceed the policy file limit
	exceptionCommentLines = 40
)

// A review can be sound where it was made and still be too broad. Question a
// blanket recommendation only when the current code makes an exception and
// the comment attached to that code says it is deliberate. Code which merely
// ignores the recommendation is a violation, not evidence against it.
func (ev *Evaluator) exceptionConflict(e *Entry) counterEvidence {
	property, isProperty := parsePropertyClaim(e.OneLine)
	once, isOnce := parseOnceClaim(e.OneLine)
	if !isProperty && !isOnce {
		return counterEvidence{}
	}
	var scope string
	for _, c := range e.Checks {
		if c.Kind == "scope" {
			if scope != "" {
				return counterEvidence{}
			}
			scope = str(c.Target, "glob")
		}
	}
	if scope == "" {
		return counterEvidence{}
	}
	if isProperty {
		return ev.propertyException(property, scope)
	}
	return ev.repeatedLookup(once, scope)
}

// exceptionTouched reports an edit to a module that a once-only claim could
// delegate to. That module isn't a target of any of the entry's own checks.
func exceptionTouched(e *Entry, changed map[string]bool) bool {
	claim, ok := parseOnceClaim(e.OneLine)
	if !ok {
		return false
	}
	for file := range changed {
		if languageOf(file) == langJS && namesSubject(file, claim.subject) {
			return true
		}
	}
	return false
}

var typedProperty = lazy("`([A-Z][A-Za-z0-9_$]*)` (?i:typed )?(?i:propert(?:y|ies)|fields?|members?|objects?)\\b")
var requiredDecorator = lazy("(?i:\\b(?:mark(?:ed)?|annotated?|decorated?|tag(?:ged)?)\\b[^.;@]{0,100}?\\bwith|\\b(?:must|should) (?:always )?(?:have|carry|use))(?i: the| an?)? `@([A-Za-z_$][A-Za-z0-9_$]*)(?:\\(\\))?`")
var claimSubject = lazy(`(?i)^(?:when|if|where|whenever) (?:a|an|the|any) ([a-z]+(?:[ -][a-z]+)?) (?:accepts|carries|contains|declares|defines|exposes|has|holds|includes|stores|takes)\b`)
var claimLimit = lazy(`(?i)\b(?:when|whenever|if|where|while|only|for|during|in|inside|within|on|except|unless|without|not|never|don't)\b`)

type propertyClaim struct {
	typeName, decorator string
	subject             []string // what the claim says declares the property
}

func parsePropertyClaim(line string) (propertyClaim, bool) {
	if strings.Count(line, "`@") != 1 {
		return propertyClaim{}, false
	}
	types := typedProperty().FindAllStringSubmatch(line, 2)
	decorator := requiredDecorator().FindStringSubmatch(line)
	if len(types) != 1 || decorator == nil {
		return propertyClaim{}, false
	}
	claim := propertyClaim{typeName: types[0][1], decorator: decorator[1]}
	rest := line
	if m := claimSubject().FindStringSubmatchIndex(line); m != nil {
		claim.subject = nameWords(line[m[2]:m[3]])
		rest = line[m[1]:]
	}
	// An exception outside a condition we can't interpret proves nothing.
	if claimLimit().MatchString(rest) {
		return propertyClaim{}, false
	}
	return claim, true
}

// The index holds property names, not their types. Follow the convention of
// naming a property after its type, then confirm the type in the live file.
func (ev *Evaluator) propertyException(claim propertyClaim, glob string) counterEvidence {
	if ev.index == nil {
		return counterEvidence{}
	}
	inScope, err := pathscope.CompileGlob(glob)
	if err != nil {
		return counterEvidence{}
	}
	words := nameWords(claim.typeName)
	if len(words) == 0 {
		return counterEvidence{}
	}
	names := []string{camelName(words)}
	if len(words) > 1 {
		names = append(names, words[len(words)-1])
	}
	type property struct {
		name string
		hit  index.SymbolHit
	}
	var found []property
	for _, name := range names {
		hits, err := ev.index.SymbolsNamed(name)
		if err != nil {
			return counterEvidence{}
		}
		for _, hit := range hits {
			if hit.Kind == "property" && languageOf(hit.Path) == langJS && inScope.MatchString(hit.Path) && namesEach(hit.Path, claim.subject) {
				found = append(found, property{name, hit})
			}
		}
	}
	sort.Slice(found, func(i, j int) bool {
		a, b := found[i].hit, found[j].hit
		if a.Path != b.Path {
			return a.Path < b.Path
		}
		return a.Start < b.Start
	})
	read := map[string]bool{}
	for _, p := range found {
		if ev.overdue() {
			return counterEvidence{}
		}
		file := p.hit.Path
		if !read[file] && len(read) == exceptionFiles {
			break
		}
		read[file] = true
		r := ev.boundedEvidence(file)
		if r.err == nil && deliberatelyOmits(r.data, p.hit, p.name, claim) {
			return counterEvidence{file, r.hash, "the current code deliberately leaves a " + claim.typeName + " property without @" + claim.decorator + " in " + file}
		}
	}
	return counterEvidence{}
}

// The index locates the member. Its type, its decorators and the comment
// must all agree in the bytes just read.
func deliberatelyOmits(data []byte, hit index.SymbolHit, name string, claim propertyClaim) bool {
	tokens := tokenize(data, langJS)
	line := 0
	for i, t := range tokens {
		if t.line < hit.Start {
			continue
		}
		if t.line > hit.End {
			break
		}
		if isPunct(tokens, i, "@") {
			j := i + 1
			for j+2 < len(tokens) && isPunct(tokens, j+1, ".") {
				j += 2
			}
			if j < len(tokens) && tokens[j].text == claim.decorator {
				return false
			}
		}
		if line == 0 && t.kind == tIdent && t.text == name && declaresType(tokens[i+1:], hit.End, claim.typeName) {
			line = t.line
		}
	}
	if line == 0 {
		return false
	}
	// The note can sit above the decorators or directly above the name.
	lines := strings.Split(string(data), "\n")
	return omitsDecorator(commentAbove(lines, hit.Start), claim.decorator) ||
		omitsDecorator(commentAbove(lines, line), claim.decorator)
}

// declaresType reads the annotation after a member name. A type argument or
// an indexed access is a different type.
func declaresType(tokens []token, end int, typeName string) bool {
	i := 0
	for isPunct(tokens, i, "?") || isPunct(tokens, i, "!") {
		i++
	}
	if !isPunct(tokens, i, ":") {
		return false
	}
	depth := 0
	for i++; i < len(tokens) && tokens[i].line <= end; i++ {
		t := tokens[i]
		if t.kind == tIdent && depth == 0 && t.text == typeName {
			return !isPunct(tokens, i+1, "[") && !isPunct(tokens, i+1, ".")
		}
		if t.kind != tPunct {
			continue
		}
		switch t.text {
		case "<", "(", "[", "{":
			depth++
		case ">", ")", "]", "}":
			depth--
			if depth < 0 {
				return false
			}
		case ";", "=", ",":
			if depth == 0 {
				return false
			}
		}
	}
	return false
}

var leftUndecorated = lazy(`(?i)\b(?:(?:intentionally|deliberately|purposely|purposefully) (?:left )?(?:undecorated|not decorated|without (?:any |a )?decorators?)|(?:must|should) not be decorated|(?:do not|don't|never) decorate)\b`)
var omitsNamed = lazy("(?i)\\b(?:(?:do not|don't|never|must not|should not)(?: be)? (?:add|apply|use|put|mark(?:ed)?|annotated?|decorated?)|(?:intentionally|deliberately|purposely) (?:not|without|omits?|omitting|omitted))(?: (?:it|this|property|field|marked|annotated|with|the|a|an)){0,4} `?$")
var pastNote = lazy(`(?i)\b(?:no longer|previously|formerly|used to|todo|fixme)\b`)

func omitsDecorator(comment, decorator string) bool {
	for _, s := range noteSentences(comment) {
		if pastNote().MatchString(s) {
			continue
		}
		at := strings.Index(s, "@"+decorator)
		if end := at + 1 + len(decorator); at >= 0 && end < len(s) && isIdentPart(s[end]) {
			at = -1
		}
		// A note about some other decorator says nothing about this one.
		if leftUndecorated().MatchString(s) && (at >= 0 || !strings.Contains(s, "@")) {
			return true
		}
		if at >= 0 && omitsNamed().MatchString(s[:at]) {
			return true
		}
	}
	return false
}

var onceOnly = lazy("(?i)\\b(?:perform|run|do|make|execute|issue|fetch) (?:the |an? )?([a-z][a-z0-9]*(?:[- ][a-z0-9]+){1,3}) (?:lookup|fetch|check|query|load|read|resolution|request) (?:only |exactly |just )?once\\b[^.;]*?\\bnot (?:again )?(?:on|for|during|in|when)\\b[^.;]{0,80}?\\b(existing|current|previous|open) ([a-z]+)\\b")
var claimException = lazy(`(?i)\b(?:unless|except|apart from|other than)\b`)

type onceClaim struct {
	subject  []string // "workflow-origin" is workflow, origin
	existing string   // the value named for an excluded turn: existingConversation
}

func parseOnceClaim(line string) (onceClaim, bool) {
	if !strings.Contains(line, "once") {
		return onceClaim{}, false
	}
	m := onceOnly().FindStringSubmatch(line)
	if m == nil || claimException().MatchString(line) {
		return onceClaim{}, false
	}
	subject := strings.TrimSuffix(strings.ToLower(m[3]), "s")
	return onceClaim{nameWords(m[1]), camelName([]string{strings.ToLower(m[2]), subject})}, true
}

// A once-only rule about one file can live in a module it delegates to. The
// rule is too broad if the caller passes the existing value unconditionally
// and the callee leaves early only when a second condition also holds, under
// a comment that says later uses are looked up again.
func (ev *Evaluator) repeatedLookup(claim onceClaim, file string) counterEvidence {
	if strings.ContainsAny(file, "*?[]{}") || languageOf(file) != langJS {
		return counterEvidence{}
	}
	r := ev.moduleEvidence(file)
	if r.err != nil {
		return counterEvidence{}
	}
	tokens := tokenize(r.data, langJS)
	for _, module := range subjectImports(tokens, claim.subject) {
		methods := delegatedCalls(tokens, module.names, claim.existing)
		if len(methods) == 0 || ev.overdue() {
			continue
		}
		target, found := ev.importedModule(file, module.from)
		if target.err != nil || found == "" {
			continue
		}
		for _, method := range methods {
			if looksUpAgain(target.data, method, claim.existing) {
				return counterEvidence{found, target.hash, "the current code repeats this lookup for some later uses in " + found}
			}
		}
	}
	return counterEvidence{}
}

func (ev *Evaluator) moduleEvidence(file string) fileRead {
	if r, ok := ev.files.cache[file]; ok {
		if len(r.data) > exceptionModuleBytes {
			return fileRead{err: errUnreadable}
		}
		return r
	}
	bounded := *ev.files
	bounded.maxBytes = exceptionModuleBytes
	r := bounded.load(file)
	if r.err == nil {
		ev.files.cache[file] = r
	}
	return r
}

// importedModule tries the source files a relative import can name. It never
// lists a directory, and the reader refuses a path outside the checkout.
func (ev *Evaluator) importedModule(importer, from string) (fileRead, string) {
	base := path.Join(path.Dir(importer), from)
	var candidates []string
	stem := base
	if languageOf(base) == langJS {
		candidates = append(candidates, base)
		stem = strings.TrimSuffix(base, path.Ext(base))
	}
	for _, ext := range []string{".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"} {
		candidates = append(candidates, stem+ext)
	}
	for _, file := range candidates {
		if r := ev.moduleEvidence(file); r.err != errMissing {
			return r, file
		}
	}
	return fileRead{err: errMissing}, ""
}

type moduleImport struct {
	from  string
	names []string
}

// subjectImports finds relative imports whose module is named after the subject.
func subjectImports(tokens []token, subject []string) []moduleImport {
	var out []moduleImport
	for i, t := range tokens {
		if t.kind != tIdent || t.text != "import" || isPunct(tokens, i-1, ".") {
			continue
		}
		var names []string
		for j := i + 1; j < len(tokens) && j-i < 256; j++ {
			next := tokens[j]
			if next.kind == tString {
				if isIdent(tokens, j-1, "from") && (strings.HasPrefix(next.text, "./") || strings.HasPrefix(next.text, "../")) && namesSubject(next.text, subject) {
					out = append(out, moduleImport{next.text, names})
				}
				break
			}
			if isPunct(tokens, j, "(") || isPunct(tokens, j, ";") {
				break
			}
			if next.kind == tIdent && next.text != "from" && next.text != "type" && next.text != "as" {
				names = append(names, next.text)
			}
		}
		if len(out) == exceptionModules {
			break
		}
	}
	return out
}

// delegatedCalls lists what the file calls on an import, or on a value typed
// or constructed as one, with the existing value and no condition around it.
func delegatedCalls(tokens []token, imported []string, existing string) []string {
	local, receiver := map[string]bool{}, map[string]bool{}
	for _, name := range imported {
		local[name] = true
	}
	for i, t := range tokens {
		if t.kind != tIdent {
			continue
		}
		if isPunct(tokens, i+1, ":") && i+2 < len(tokens) && tokens[i+2].kind == tIdent && local[tokens[i+2].text] ||
			isPunct(tokens, i+1, "=") && isIdent(tokens, i+2, "new") && i+3 < len(tokens) && local[tokens[i+3].text] {
			receiver[t.text] = true
		}
	}
	var out []string
	seen := map[string]bool{}
	for i, t := range tokens {
		if t.kind != tIdent || seen[t.text] || !isPunct(tokens, i+1, "(") {
			continue
		}
		start := i
		if isPunct(tokens, i-1, ".") {
			start = i - 2
			if start < 0 || tokens[start].kind != tIdent || !receiver[tokens[start].text] && !local[tokens[start].text] {
				continue
			}
		} else if !local[t.text] || isIdent(tokens, i-1, "new") || isIdent(tokens, i-1, "function") {
			continue
		}
		end := closing(tokens, i+1)
		if end < 0 || !hasIdent(tokens[i+2:end], existing) || dependsOn(tokens, start, existing) {
			continue
		}
		seen[t.text] = true
		out = append(out, t.text)
	}
	return out
}

// dependsOn reports that a call might be skipped for an existing value: by its
// own statement, a surrounding block, or an earlier exit from its function.
func dependsOn(tokens []token, call int, existing string) bool {
	for i := call - 1; i >= 0; i-- {
		t := tokens[i]
		if t.kind == tPunct && (t.text == ";" || t.text == "{" || t.text == "}") {
			break
		}
		if t.kind == tIdent && (t.text == existing || t.text == "if") || t.kind == tPunct && (t.text == "?" || t.text == "&" || t.text == "|") {
			return true
		}
	}
	var blocks []int
	for i := 0; i < call; i++ {
		if isPunct(tokens, i, "{") {
			blocks = append(blocks, i)
		} else if isPunct(tokens, i, "}") && len(blocks) > 0 {
			blocks = blocks[:len(blocks)-1]
		}
	}
	body := -1
	for _, open := range blocks {
		if isIdent(tokens, open-1, "else") {
			return true
		}
		if isPunct(tokens, open-1, ")") {
			if from := opening(tokens, open-1); from >= 0 && (isIdent(tokens, from-1, "if") || isIdent(tokens, from-1, "while")) && hasIdent(tokens[from:open], existing) {
				return true
			}
		}
		if body < 0 && !declaresContainer(tokens, open) {
			body = open
		}
	}
	for i := body + 1; i < call; i++ {
		if always, _ := exitsFor(tokens, i, existing); always {
			return true
		}
	}
	return false
}

func declaresContainer(tokens []token, open int) bool {
	for i := open - 1; i >= 0; i-- {
		if t := tokens[i]; t.kind == tPunct && (t.text == ";" || t.text == "{" || t.text == "}") {
			break
		}
		if isIdent(tokens, i, "class") || isIdent(tokens, i, "namespace") {
			return true
		}
	}
	return false
}

var repeatsLater = lazy(`(?i)\bre-?(?:check|fetch|load|query|queri|read|resolv|run|evaluat|validat)[a-z]*\b[^.;]{0,80}\b(?:later|subsequent|following|each|every|existing)\b`)

func looksUpAgain(data []byte, method, existing string) bool {
	tokens := tokenize(data, langJS)
	open, end := methodBody(tokens, method)
	if open < 0 {
		return false
	}
	lines := strings.Split(string(data), "\n")
	found := false
	for i := open + 1; i < end; i++ {
		always, sometimes := exitsFor(tokens, i, existing)
		if always {
			return false
		}
		if !sometimes || found {
			continue
		}
		for _, s := range noteSentences(commentAbove(lines, tokens[i].line)) {
			if repeatsLater().MatchString(s) && !negativeInvocation().MatchString(s) && !pastNote().MatchString(s) {
				found = true
			}
		}
	}
	return found
}

// exitsFor classifies an early exit at i: one taken whenever the named value
// is present, or one that also needs another condition. Anything else,
// including a mix of "and" with "or", is neither.
func exitsFor(tokens []token, i int, name string) (always, sometimes bool) {
	if !isIdent(tokens, i, "if") || !isPunct(tokens, i+1, "(") {
		return false, false
	}
	end := closing(tokens, i+1)
	if end < 0 {
		return false, false
	}
	after := end + 1
	if isPunct(tokens, after, "{") {
		after++
	}
	if !isIdent(tokens, after, "return") && !isIdent(tokens, after, "throw") && !isIdent(tokens, after, "continue") {
		return false, false
	}
	present, and, or := false, false, false
	start, depth := i+2, 0
	for j := i + 2; j <= end; j++ {
		if j < end && tokens[j].kind == tPunct {
			switch tokens[j].text {
			case "(", "[", "{":
				depth++
			case ")", "]", "}":
				depth--
			}
		}
		isAnd := depth == 0 && isPunct(tokens, j, "&") && isPunct(tokens, j+1, "&")
		isOr := depth == 0 && isPunct(tokens, j, "|") && isPunct(tokens, j+1, "|")
		if j < end && !isAnd && !isOr {
			continue
		}
		present = present || testsPresence(tokens[start:j], name)
		and, or = and || isAnd, or || isOr
		j++
		start = j + 1
	}
	return present && !and, present && and && !or
}

// testsPresence accepts x, !!x and x != null, in either strictness.
func testsPresence(tokens []token, name string) bool {
	if len(tokens) == 3 && isPunct(tokens, 0, "!") && isPunct(tokens, 1, "!") {
		tokens = tokens[2:]
	}
	if !isIdent(tokens, 0, name) {
		return false
	}
	if len(tokens) == 1 {
		return true
	}
	last := len(tokens) - 1
	return (last == 3 || last == 4 && isPunct(tokens, 3, "=")) && isPunct(tokens, 1, "!") && isPunct(tokens, 2, "=") &&
		(isIdent(tokens, last, "null") || isIdent(tokens, last, "undefined"))
}

// methodBody finds the braces of the only definition with this name. Two
// definitions are ambiguous, as is one this tokenizer can't delimit.
func methodBody(tokens []token, name string) (open, end int) {
	open, end = -1, -1
	for i := range tokens {
		if !isIdent(tokens, i, name) || !isPunct(tokens, i+1, "(") || isPunct(tokens, i-1, ".") {
			continue
		}
		params := closing(tokens, i+1)
		if params < 0 {
			continue
		}
		body := bodyAfter(tokens, params+1)
		if body < 0 {
			continue
		}
		last := closing(tokens, body)
		if last < 0 || open >= 0 {
			return -1, -1
		}
		open, end = body, last
	}
	return open, end
}

// bodyAfter skips a return type, which can itself contain braces.
func bodyAfter(tokens []token, at int) int {
	if isPunct(tokens, at, "{") {
		return at
	}
	if !isPunct(tokens, at, ":") {
		return -1
	}
	angle := 0
	for i := at + 1; i < len(tokens); i++ {
		if tokens[i].kind != tPunct {
			continue
		}
		switch tokens[i].text {
		case "<":
			angle++
		case ">":
			if angle > 0 && !isPunct(tokens, i-1, "=") {
				angle--
			}
		case "(", "[", "{":
			if tokens[i].text == "{" && angle == 0 && !isPunct(tokens, i-1, ":") && !isPunct(tokens, i-1, "|") && !isPunct(tokens, i-1, "&") {
				return i
			}
			if i = closing(tokens, i); i < 0 {
				return -1
			}
		case ";", ",", ")", "}":
			if angle == 0 {
				return -1
			}
		}
	}
	return -1
}

func isPunct(tokens []token, i int, text string) bool {
	return i >= 0 && i < len(tokens) && tokens[i].kind == tPunct && tokens[i].text == text
}

func isIdent(tokens []token, i int, text string) bool {
	return i >= 0 && i < len(tokens) && tokens[i].kind == tIdent && tokens[i].text == text
}

func hasIdent(tokens []token, name string) bool {
	for i := range tokens {
		if isIdent(tokens, i, name) {
			return true
		}
	}
	return false
}

func closing(tokens []token, open int) int {
	depth := 0
	for i := open; i < len(tokens); i++ {
		if tokens[i].kind != tPunct {
			continue
		}
		switch tokens[i].text {
		case "(", "[", "{":
			depth++
		case ")", "]", "}":
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return -1
}

func opening(tokens []token, end int) int {
	depth := 0
	for i := end; i >= 0; i-- {
		if tokens[i].kind != tPunct {
			continue
		}
		switch tokens[i].text {
		case ")", "]", "}":
			depth++
		case "(", "[", "{":
			if depth--; depth == 0 {
				return i
			}
		}
	}
	return -1
}

// commentAbove returns the comment that ends on the line directly above a
// 1-based line. A blank line detaches it.
func commentAbove(lines []string, line int) string {
	at := line - 2
	if at < 0 || at >= len(lines) {
		return ""
	}
	last := strings.TrimSpace(lines[at])
	block := strings.HasSuffix(last, "*/")
	if !block && !strings.HasPrefix(last, "//") {
		return ""
	}
	first := at
	for ; first >= 0 && at-first < exceptionCommentLines; first-- {
		row := strings.TrimSpace(lines[first])
		if block && strings.Contains(row, "/*") {
			if !strings.HasPrefix(row, "/*") {
				return ""
			}
			block = false
			first--
			break
		}
		if !block && !strings.HasPrefix(row, "//") {
			break
		}
	}
	if block {
		return ""
	}
	var text []string
	for _, row := range lines[first+1 : at+1] {
		text = append(text, strings.Trim(row, "/* \t\r"))
	}
	return normalizeQuote(strings.Join(text, " "))
}

func noteSentences(text string) []string {
	return strings.Split(strings.NewReplacer("; ", "\n", ". ", "\n", "? ", "\n", "! ", "\n").Replace(text), "\n")
}

// nameWords splits an identifier, a file name or a phrase into lower-case words.
func nameWords(name string) []string {
	var words []string
	start := 0
	upper := func(c byte) bool { return c >= 'A' && c <= 'Z' }
	add := func(end int) {
		if end > start {
			words = append(words, strings.ToLower(name[start:end]))
		}
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		switch {
		case !isIdentPart(c) || c == '_' || c == '$':
			add(i)
			start = i + 1
		case upper(c) && i > start && (!upper(name[i-1]) || i+1 < len(name) && name[i+1] >= 'a' && name[i+1] <= 'z'):
			add(i)
			start = i
		}
	}
	add(len(name))
	return words
}

func camelName(words []string) string {
	var out strings.Builder
	for i, word := range words {
		if i > 0 {
			word = strings.ToUpper(word[:1]) + word[1:]
		}
		out.WriteString(word)
	}
	return out.String()
}

// namesSubject reports a file name that contains the whole subject in order.
func namesSubject(file string, subject []string) bool {
	return len(subject) > 0 && strings.Contains(" "+strings.Join(nameWords(path.Base(file)), " ")+" ", " "+strings.Join(subject, " ")+" ")
}

// namesEach reports a path that contains every word, in any order.
func namesEach(file string, words []string) bool {
	have := map[string]bool{}
	for _, word := range nameWords(file) {
		have[word] = true
	}
	for _, word := range words {
		if !have[word] && !have[word+"s"] {
			return false
		}
	}
	return true
}
