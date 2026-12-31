package entries

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/mex-memory/mex/native/internal/noteguard"
	"github.com/mex-memory/mex/native/internal/tokens"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/record/place"
)

const maxScanBytes = 8 * 1024 * 1024
const maxChildren = 10000
const cacheVersion = 3

type Item struct {
	Entry                     *Entry `json:"entry"`
	Level                     string `json:"level"`
	Path                      string `json:"path"`
	Hash                      string `json:"hash"`
	Full, OneLine             string
	FullTokens, OneLineTokens int
	Scopes                    []*Scope `json:"-"`
	// Hint eligibility depends on source identity, consumer and observation
	// state, not just a valid file. The later gate must explicitly clear it.
	NeedsHintGate bool
	// HasPractice retains the presence of a practice record in a light snapshot.
	HasPractice   bool `json:"-"`
	uncheckedOnly bool
	// Generated is true when the entry says its files are generated; such a
	// pitfall also fires at an edit attempt.
	Generated bool `json:"generated,omitempty"`
}

// OnlyUncheckedPractice distinguishes a bare unchecked marker from a
// measured practice or any configured check. An unknown marker in a light
// snapshot must never be taken as evidence that no practice applies.
func (it *Item) OnlyUncheckedPractice() bool {
	p := it.Entry.Practice
	if p == nil {
		return it.HasPractice && it.uncheckedOnly
	}
	return p.Verdict == "unchecked" && p.Form == "" && p.Check == nil && p.Changed == nil &&
		p.N == nil && p.Follows == nil && p.Newest == nil && p.PRs == nil && p.Until == ""
}

type Snapshot struct {
	// Light snapshots carry no text and only command checks (LoadLight).
	Stamp          string
	Light          bool
	Items          []Item
	Retired        []string
	Parsed, Reused int

	patterns *Patterns // built on first use by Patterns()
}
type fileCache struct {
	Size  int64
	MTime int64
	Hash  string
	Entry *Entry
}
type cacheFile struct {
	Version int
	Written int64
	Files   map[string]fileCache
}

// CachePath is checkout-specific even for worktrees sharing a project id.
func CachePath(directory, project, checkout string) string {
	return filepath.Join(directory, "delivery-entries", place.ShortHash(project+"\n"+checkout)+".json")
}

// Load validates source metadata on every call. Directory metadata alone
// cannot detect an in-place edit. The cache avoids YAML work for unchanged
// entries, never authorizes delivery or replaces store/verdict gates.
func Load(directory, home, project, checkout string) (answer Snapshot, failure error) {
	if !validComponent(project) {
		return Snapshot{}, ErrInvalid
	}
	if home != "" && project != "" {
		check, err := noteguard.Begin(filepath.Join(home, "projects", project, "notes"))
		if err != nil {
			return Snapshot{}, err
		}
		defer func() {
			if err := check(); err != nil {
				answer, failure = Snapshot{}, err
			}
		}()
	}

	var result Snapshot
	if directory == "" || checkout == "" || !validComponent(project) {
		return result, ErrInvalid
	}
	path := CachePath(directory, project, checkout)
	old := cacheFile{}
	if b, err := readRegular(path, 32*1024*1024); err == nil {
		if json.Unmarshal(b, &old) != nil {
			old = cacheFile{}
		}
	}
	if old.Version != cacheVersion {
		old = cacheFile{}
	}
	next := cacheFile{Version: cacheVersion, Written: time.Now().UnixNano(), Files: map[string]fileCache{}}
	type store struct {
		base   string
		parts  []string
		level  string
		nested bool
	}
	inForce := InForce(home, project)
	stores := []store{{checkout, []string{".mex", "learned"}, "team", true}}
	if home != "" {
		stores = append(stores, store{home, []string{"projects", project, "notes"}, "personal", false}, store{home, []string{"projects", project, "hints"}, "hint", false})
	}
	total, seen := 0, 0
	globs := map[string]*Scope{}
	dirty := old.Files == nil
	for _, s := range stores {
		root, err := contained(s.base, s.parts)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return Snapshot{}, err
		}
		// Recheck below the resolved root after scanning too, so a directory
		// retarget during this load cannot publish a redirected snapshot.
		originalRoot := root
		ids := map[string]bool{}
		var walk func(string, bool) error
		walk = func(folder string, nested bool) error {
			dir, err := os.Open(folder)
			if err != nil {
				return err
			}
			defer dir.Close()
			openedFolder, err := dir.Stat()
			if err != nil {
				return err
			}
			for {
				children, readErr := dir.ReadDir(128)
				for _, child := range children {
					seen++
					if seen > maxChildren {
						return errors.New("entry directory scan bound exceeded")
					}
					full := filepath.Join(folder, child.Name())
					info, err := child.Info()
					if err != nil {
						return err
					}
					if info.Mode()&os.ModeSymlink != 0 {
						return errors.New("redirected entry store")
					}
					if info.IsDir() {
						if nested && isKind(child.Name()) {
							if err := walk(full, false); err != nil {
								return err
							}
						}
						continue
					}
					if !strings.HasSuffix(child.Name(), ".md") || !idRE().MatchString(strings.TrimSuffix(child.Name(), ".md")) {
						continue
					}
					if !info.Mode().IsRegular() {
						return errors.New("entry is not a regular file")
					}
					id := strings.TrimSuffix(child.Name(), ".md")
					if ids[id] {
						return errors.New("duplicate entry id")
					}
					ids[id] = true
					if info.Size() > MaxEntryBytes {
						return ErrInvalid
					}
					total += int(info.Size())
					if total > maxScanBytes {
						return errors.New("entry byte scan bound exceeded")
					}
					hit, ok := old.Files[full]
					if ok && hit.Size == info.Size() && hit.MTime == info.ModTime().UnixNano() && hit.MTime < old.Written-int64(2*time.Second) {
						result.Reused++
					} else {
						data, err := readRegular(full, MaxEntryBytes)
						if err != nil {
							return err
						}
						h := sha256.Sum256(data)
						entry, _ := Parse(data)
						hit = fileCache{info.Size(), info.ModTime().UnixNano(), "sha256:" + hex.EncodeToString(h[:]), entry}
						result.Parsed++
						dirty = true
					}
					next.Files[full] = hit
					if hit.Entry == nil || hit.Entry.ID != id {
						continue
					}
					if hit.Entry.Status == "retired" {
						result.Retired = append(result.Retired, id)
						continue
					}
					// A proposed decision is delivered only once it is in force.
					usable := Usable(hit.Entry, inForce)
					if usable == nil {
						continue
					}
					item := Item{Entry: usable, Level: s.level, Path: full, Hash: hit.Hash, NeedsHintGate: s.level == "hint"}
					label := Label(hit.Entry, s.level)
					item.Full = label + " " + hit.Entry.Text
					item.OneLine = label + " " + hit.Entry.OneLine
					item.FullTokens = EstimateTokens(item.Full)
					item.OneLineTokens = EstimateTokens(item.OneLine)
					item.Generated = generatedRE().MatchString(hit.Entry.OneLine + " " + hit.Entry.Text)
					for _, scope := range hit.Entry.Scope {
						sc := globs[scope]
						if sc == nil {
							var err error
							if sc, err = newScope(scope); err != nil {
								return err
							}
							globs[scope] = sc
						}
						item.Scopes = append(item.Scopes, sc)
					}
					result.Items = append(result.Items, item)
				}
				if errors.Is(readErr, io.EOF) {
					break
				}
				if readErr != nil {
					return readErr
				}
			}
			currentFolder, err := os.Lstat(folder)
			if err != nil || !currentFolder.IsDir() || currentFolder.Mode()&os.ModeSymlink != 0 || !os.SameFile(openedFolder, currentFolder) {
				return errors.New("entry directory changed during scan")
			}
			return nil
		}
		if err = walk(root, s.nested); err != nil {
			return Snapshot{}, err
		}
		root, err = contained(s.base, s.parts)
		if err != nil || !samePath(root, originalRoot) {
			return Snapshot{}, errors.New("entry directory changed during scan")
		}
	}
	if len(old.Files) != len(next.Files) {
		dirty = true
	}
	if dirty {
		saveCache(path, next)
	}
	return result, nil
}
func isKind(s string) bool {
	for _, k := range Kinds {
		if s == k {
			return true
		}
	}
	return false
}
func validComponent(s string) bool {
	if s == "" || s == "." || s == ".." {
		return false
	}
	for _, r := range s {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("._-", r)) {
			return false
		}
	}
	return true
}
func contained(base string, parts []string) (string, error) {
	resolved, err := place.RealPath(base)
	if err != nil {
		return "", err
	}
	current := resolved
	for _, p := range parts {
		if !validComponent(p) {
			return "", ErrInvalid
		}
		current = filepath.Join(current, p)
		st, err := os.Lstat(current)
		if err != nil {
			return "", err
		}
		if !st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("redirected entry directory")
		}
		real, err := place.RealPath(current)
		if err != nil || !samePath(real, current) {
			return "", errors.New("redirected entry directory")
		}
	}
	return current, nil
}
func samePath(a, b string) bool {
	return filepath.Clean(a) == filepath.Clean(b) || runtime.GOOS == "windows" && strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}
func readRegular(path string, max int) ([]byte, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() || before.Size() > int64(max) {
		return nil, ErrInvalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(before, opened) {
		return nil, ErrInvalid
	}
	buf := make([]byte, 0, opened.Size()+1)
	data, err := readAllInto(buf, io.LimitReader(f, int64(max)+1))
	if err != nil {
		return nil, err
	}
	after, err := f.Stat()
	leaf, leafErr := os.Lstat(path)
	if err != nil || leafErr != nil || !os.SameFile(opened, leaf) || !leaf.Mode().IsRegular() || len(data) > max || int64(len(data)) != after.Size() || opened.Size() != after.Size() || !opened.ModTime().Equal(after.ModTime()) {
		return nil, ErrInvalid
	}
	return data, nil
}
func saveCache(path string, c cacheFile) {
	b, err := json.Marshal(c)
	if err != nil {
		return
	}
	dir := filepath.Dir(path)
	if os.MkdirAll(dir, 0700) != nil {
		return
	}
	f, err := os.CreateTemp(dir, ".snapshot-*")
	if err != nil {
		return
	}
	_, werr := f.Write(b)
	cerr := f.Close()
	if werr != nil || cerr != nil || os.Rename(f.Name(), path) != nil {
		_ = os.Remove(f.Name())
	}
}

// EstimateTokens prices authored prose. Code and tool output use tokens.Code.
func EstimateTokens(s string) int { return tokens.Prose(s) }

var learnedID = lazy(`^mx_deep[a-f0-9]{32}$`)
var reviewPR = lazy(`^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}/pull/([1-9][0-9]{0,9})$`)

const TrialLabel = "[learned, trial]"

// TrialReference adds only a number from a canonical PR link. A review
// is historical evidence, not approval of the inferred rule.
func (e *Entry) TrialReference(level string) string {
	if e.Source.Type == "review" && e.LearnedTrial() {
		if m := reviewPR().FindStringSubmatch(e.Source.Ref); m != nil {
			if level == "personal" {
				return " [personal advisory from PR #" + m[1] + "]"
			}
			return " [advisory from PR #" + m[1] + "]"
		}
	}
	return ""
}

// Label is shared by every delivery form, so content hashes agree on resume.
func Label(e *Entry, level string) string {
	return strings.TrimSuffix(provenanceLabel(e, level)+" "+e.ReviewQualifier(), " ")
}

func provenanceLabel(e *Entry, level string) string {
	// Moving a learned entry into the team's files does not confirm it.
	if e.LearnedTrial() {
		return TrialLabel + e.TrialReference(level)
	}
	if (e.Evidence == "mined" || e.Evidence == "observed") && e.Source.Label != "" {
		return "[" + e.Source.Label + "]"
	}
	switch level {
	case "hint":
		return "[hint, seen once]"
	case "team":
		source := e.Evidence
		if source == "ci" {
			source = "CI"
		}
		if source == "person" {
			source = "a person"
		}
		return "[team, from " + source + "]"
	default:
		if e.Source.Type == "config" {
			return "[repo, from " + e.Source.Ref + "]"
		}
		if (e.Source.Type == "review" || e.Source.Type == "docs" || e.Source.Type == "person") && learnedID().MatchString(e.ID) {
			return "[learned, not shared]"
		}
		if e.Source.Type != "person" {
			return "[personal, from " + e.Evidence + "]"
		}
		date, agent := e.Created, ""
		fields := strings.Fields(e.Source.Ref)
		// A note an agent saved with `mex note` for the person says so.
		if len(fields) == 5 && fields[0] == "mex" && fields[1] == "note" && fields[2] == "by" {
			date, agent = fields[4], fields[3]
		}
		if len(fields) >= 2 && fields[0] == "capture" {
			date = fields[1]
		}
		if len(fields) == 3 && fields[0] == "mex" && (fields[1] == "edit" || fields[1] == "note") {
			date = fields[2]
		}
		d, err := time.Parse(time.RFC3339, date)
		if err == nil {
			d = d.Local()
		} else {
			d, err = time.Parse("2006-01-02", date)
		}
		if err != nil {
			d, _ = time.Parse("2006-01-02", e.Created)
			agent = ""
		}
		if name := map[string]string{"claude-code": "Claude Code", "codex": "Codex"}[agent]; name != "" {
			agent = name
		}
		if agent != "" {
			return "[" + agent + " noted, " + d.Format("2 Jan") + "]"
		}
		return "[you said, " + d.Format("2 Jan") + "]"
	}
}

// readAllInto reads into a buffer sized from the file's length, so a large
// cache file is read without repeated growth.
func readAllInto(buf []byte, r io.Reader) ([]byte, error) {
	for {
		if len(buf) == cap(buf) {
			buf = append(buf, 0)[:len(buf)]
		}
		n, err := r.Read(buf[len(buf):cap(buf)])
		buf = buf[:len(buf)+n]
		if err == io.EOF {
			return buf, nil
		}
		if err != nil {
			return buf, err
		}
	}
}
