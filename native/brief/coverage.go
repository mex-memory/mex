package brief

import (
	"bytes"
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/record/place"
	"go.yaml.in/yaml/v3"
)

// CoverageFile records exact, currently present native text, not a plan to write it.
type CoverageFile struct {
	Path      string   `json:"path"`
	Agents    []string `json:"agents"`
	Scope     []string `json:"scope"`
	IDs       []string `json:"ids"`
	Hash      string   `json:"hash"`
	generated map[string]string
}

type Coverage struct {
	Files            []CoverageFile `json:"files"`
	nativeUnverified bool
	// movedAreas are folders whose generated AGENTS.md is gone with the
	// folder itself, most often renamed along with it. The notes scoped to
	// that folder are what the file carried.
	movedAreas []string
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

// Covers is the delivery gate shared by the brief and the later moment controller.
// path is checkout-relative; an empty path denotes the checkout's root area.
func (c Coverage) Covers(id, agent, file string) bool {
	for _, f := range c.Files {
		if !contains(f.IDs, id) || !contains(f.Agents, agent) {
			continue
		}
		for _, scope := range f.Scope {
			if index.MatchesScope(scope, file) {
				return true
			}
		}
	}
	return false
}

type ruleCache struct {
	Version int    `json:"version"`
	Root    string `json:"root"`
	Files   []struct {
		Path, Format, Hash string
		Agents, Scope      []string
	} `json:"files"`
	Entries []struct {
		Path  string `json:"path"`
		Entry struct {
			Mex  entries.Entry `json:"mex"`
			Text string        `json:"text"`
		} `json:"entry"`
	} `json:"entries"`
	Review []struct {
		Paths []string `json:"paths"`
	} `json:"review"`
}

func readRules(root, home *os.Root, opts Options) ruleCache {
	var cache ruleCache
	data, err := readFile(home, "projects/"+opts.ProjectID+"/rule-files.json", maxScanBytes)
	if err != nil || json.Unmarshal(data, &cache) != nil || cache.Version != 1 || len(cache.Files) > maxFiles || len(cache.Entries) > check.MaxEntries {
		return ruleCache{}
	}
	// A worktree has a different rule-file snapshot, even when notes are shared.
	cacheRoot, rootErr := place.RealPath(cache.Root)
	if rootErr != nil || filepath.Clean(cacheRoot) != filepath.Clean(opts.Checkout) {
		return ruleCache{}
	}
	valid := map[string]bool{}
	earlyAgents := os.Getenv("MEX_EARLY_AGENTS") == "1"
	bytes := 0
	for _, f := range cache.Files {
		if !earlyAgents && !releaseRulePath(f.Path) {
			continue
		}
		body, err := readFile(root, f.Path, maxRuleBytes)
		bytes += len(body)
		if bytes > maxScanBytes {
			return ruleCache{}
		}
		if err == nil && hash(body) == f.Hash {
			valid[f.Path] = true
		}
	}
	files := cache.Files[:0]
	for _, f := range cache.Files {
		if valid[f.Path] {
			files = append(files, f)
		}
	}
	cache.Files = files
	entries := cache.Entries[:0]
	for _, e := range cache.Entries {
		if valid[e.Path] {
			entries = append(entries, e)
		}
	}
	cache.Entries = entries
	if !earlyAgents {
		review := cache.Review[:0]
		for _, item := range cache.Review {
			supported := true
			for _, name := range item.Paths {
				if !releaseRulePath(name) {
					supported = false
					break
				}
			}
			if supported {
				review = append(review, item)
			}
		}
		cache.Review = review
	}
	return cache
}

// A scan written before the release filter can still be present on disk.
func releaseRulePath(name string) bool {
	for _, dir := range []string{".github/instructions/", ".cursor/rules/", ".kiro/steering/", ".agent/rules/", ".agents/rules/"} {
		if strings.HasPrefix(name, dir) {
			return false
		}
	}
	switch path.Base(name) {
	case "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md":
		return true
	}
	return strings.HasPrefix(name, ".claude/rules/") && strings.HasSuffix(name, ".md")
}

var entryComment = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`<!-- (?:mex:)?(mx_[a-z0-9]{6,64}) -->`) })

// ReadCoverage is read-only. A missing/changed/hand-edited generated file never
// suppresses delivery. Rule scans are accepted only for this exact checkout and
// while each original rule file still has the scanned hash.
func ReadCoverage(opts Options) Coverage {
	return readCoverageOptions(opts, true)
}

// ReadGeneratedCoverage avoids the imported-rule scan on the moment hot path.
func ReadGeneratedCoverage(opts Options) Coverage {
	return readCoverageOptions(opts, false)
}

func readCoverageOptions(opts Options, includeRules bool) Coverage {
	canonical, err := place.RealPath(opts.Checkout)
	if err != nil {
		return Coverage{}
	}
	opts.Checkout = canonical
	root, err := os.OpenRoot(opts.Checkout)
	if err != nil {
		return Coverage{}
	}
	defer root.Close()
	home, _ := os.OpenRoot(opts.MexHome)
	if home != nil {
		defer home.Close()
	}
	cache := ruleCache{}
	if includeRules {
		cache = readRules(root, home, opts)
	}
	return readCoverage(root, home, opts, cache)
}

func readCoverage(root, home *os.Root, opts Options, cache ruleCache) Coverage {
	c := Coverage{Files: []CoverageFile{}}
	for _, f := range cache.Files {
		ids := []string{}
		for _, e := range cache.Entries {
			if e.Path == f.Path {
				ids = append(ids, e.Entry.Mex.ID)
			}
		}
		agents := nativeAgents(root, f.Path, f.Agents)
		c.Files = append(c.Files, CoverageFile{Path: f.Path, Agents: agents, Scope: f.Scope, IDs: ids, Hash: f.Hash})
	}
	for _, source := range []struct {
		root *os.Root
		file string
	}{{root, ".mex/native.json"}, {home, "projects/" + opts.ProjectID + "/native-local.json"}} {
		var manifest struct {
			Version   int                          `json:"version"`
			Files     map[string]string            `json:"files"`
			Checkouts map[string]map[string]string `json:"checkouts"`
		}
		data, err := readFile(source.root, source.file, 128<<10)
		if err != nil || json.Unmarshal(data, &manifest) != nil || manifest.Version != 1 {
			continue
		}
		if files, ok := manifest.Checkouts[opts.Checkout]; source.root == home && ok {
			manifest.Files = files
		}
		if len(manifest.Files) > maxFiles {
			continue
		}
		for name, want := range manifest.Files {
			body, err := readFile(root, name, 8<<10)
			if err != nil {
				// A directory rename can carry its generated AGENTS.md along.
				if path.Base(name) == "AGENTS.md" && path.Dir(name) != "." && safePath(name) {
					// Claude Code reads no AGENTS.md under a CLAUDE.md.
					_, err := root.Stat(path.Dir(name))
					if os.IsNotExist(err) && !(opts.Agent == "claude-code" && claudeFileOnPath(root, path.Dir(name))) {
						c.movedAreas = append(c.movedAreas, path.Dir(name))
					}
				}
				continue
			}
			if !strings.Contains(string(body), "<!-- mex:generated") {
				continue
			}
			body = []byte(strings.ReplaceAll(string(body), "\r\n", "\n"))
			if hash(body) != want {
				c.nativeUnverified = true
				continue
			}
			f := CoverageFile{Path: name, Hash: want, generated: map[string]string{}}
			switch {
			case path.Base(name) == "AGENTS.md":
				f.Agents = nativeAgents(root, name, []string{"codex", "claude-code"})
				if path.Dir(name) == "." {
					f.Agents = append(f.Agents, "copilot")
				}
				area := path.Dir(name)
				f.Scope = []string{"**"}
				if area != "." {
					f.Scope = []string{area + "/**"}
				}
			case strings.HasPrefix(name, ".claude/rules/") && strings.HasSuffix(name, ".md"):
				f.Agents, f.Scope = []string{"claude-code"}, []string{"**"}
				if strings.HasPrefix(string(body), "---\n") {
					head, _, ok := strings.Cut(string(body[4:]), "\n---\n")
					var front struct {
						Paths []string `yaml:"paths"`
					}
					if !ok || yaml.Unmarshal([]byte(head), &front) != nil || len(front.Paths) == 0 || len(front.Paths) > 32 {
						continue
					}
					f.Scope = front.Paths
				}
			case strings.HasPrefix(name, ".github/instructions/") && strings.HasSuffix(name, ".instructions.md"):
				head, _, ok := strings.Cut(strings.TrimPrefix(string(body), "---\n"), "\n---\n")
				var front struct {
					ApplyTo string `yaml:"applyTo"`
				}
				if !ok || yaml.Unmarshal([]byte(head), &front) != nil || front.ApplyTo == "" {
					continue
				}
				f.Agents, f.Scope = []string{"copilot"}, []string{front.ApplyTo}
			default:
				continue
			}
			for _, match := range entryComment().FindAllSubmatchIndex(body, -1) {
				id := string(body[match[2]:match[3]])
				f.IDs = append(f.IDs, id)
				start := bytes.LastIndexByte(body[:match[0]], '\n') + 1
				f.generated[id] = normalizeFallbackText(string(body[start:match[0]]))
			}
			c.Files = append(c.Files, f)
		}
	}
	sort.Slice(c.Files, func(i, j int) bool { return c.Files[i].Path < c.Files[j].Path })
	sort.Strings(c.movedAreas)
	addObserved(&c, root, opts)
	if opts.NativeCwd != "" {
		cwd, err := place.RealPath(opts.NativeCwd)
		rel, inside := place.RelativeToCheckout(opts.Checkout, cwd)
		if cwd == opts.Checkout {
			rel, inside = "", true
		}
		for i := range c.Files {
			folder := path.Dir(c.Files[i].Path)
			if err != nil || !inside || (folder != "." && rel != folder && !strings.HasPrefix(rel, folder+"/")) {
				agents := []string{}
				for _, agent := range c.Files[i].Agents {
					if agent != "codex" {
						agents = append(agents, agent)
					}
				}
				c.Files[i].Agents = agents
			}
		}
	}
	return c
}

// claudeFileOnPath reports a CLAUDE.md, CLAUDE.local.md or .claude/CLAUDE.md
// in the root or any folder down to this one. Claude Code then reads no
// AGENTS.md there (its default "CLAUDE.md or AGENTS.md" rule).
func claudeFileOnPath(root *os.Root, folder string) bool {
	dirs := []string{"."}
	if folder != "." && folder != "" {
		parts := strings.Split(folder, "/")
		for i := range parts {
			dirs = append(dirs, strings.Join(parts[:i+1], "/"))
		}
	}
	for _, d := range dirs {
		for _, f := range []string{"CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"} {
			if _, err := root.Lstat(path.Join(d, f)); err == nil {
				return true
			}
		}
	}
	return false
}

// Recheck sibling precedence now, rather than relying on a previous scan.
func nativeAgents(root *os.Root, name string, agents []string) []string {
	result := []string{}
	for _, agent := range agents {
		base, folder := path.Base(name), path.Dir(name)
		if agent == "claude-code" && (base == "AGENTS.md" || base == "AGENTS.override.md") {
			if base == "AGENTS.override.md" {
				continue
			}
			if claudeFileOnPath(root, folder) {
				continue
			}
		}
		if agent == "codex" && base == "AGENTS.md" {
			if info, err := root.Lstat(path.Join(folder, "AGENTS.override.md")); err == nil && info.Size() > 0 {
				continue
			}
		}
		if agent == "codex" && !codexWithinBudget(root, name) {
			continue
		}
		result = append(result, agent)
	}
	return result
}

// Codex's default project-document budget is cumulative along the ancestor
// chain. A partly loaded file cannot authorize suppressing a whole entry.
func codexWithinBudget(root *os.Root, name string) bool {
	folder := path.Dir(name)
	dirs := []string{"."}
	if folder != "." {
		parts := strings.Split(folder, "/")
		for i := range parts {
			dirs = append(dirs, strings.Join(parts[:i+1], "/"))
		}
	}
	remaining := 32 << 10
	for _, dir := range dirs {
		selected := path.Join(dir, "AGENTS.md")
		if info, err := root.Lstat(path.Join(dir, "AGENTS.override.md")); err == nil && info.Size() > 0 {
			selected = path.Join(dir, "AGENTS.override.md")
		}
		if _, err := root.Lstat(selected); os.IsNotExist(err) {
			continue
		}
		data, err := readFile(root, selected, 32<<10)
		if err != nil || len(data) > remaining {
			return false
		}
		remaining -= len(data)
		if selected == name {
			return true
		}
	}
	return false
}
