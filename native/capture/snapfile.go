package capture

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/record/place"
)

const (
	// snapFresh is how long the other process may reuse a snapshot. The two
	// Claude hooks run one after the other. After a few seconds the next
	// command may have changed the tree.
	snapFresh = 5 * time.Second
	snapMax   = 1 << 20
	// maxSnapMarks bounds the files re-stated on a hit. More than that is a
	// bulk change, and stating each one would cost what the snapshot saved.
	maxSnapMarks = 128
	snapVersion  = 1
)

// snapRecord is one process's snapshot for one tool call. The patch is
// base64 because a diff is bytes, and JSON would replace bytes that are
// not UTF-8.
type snapRecord struct {
	Version   int        `json:"version"`
	Checkout  string     `json:"checkout"`
	Head      string     `json:"head"`
	Key       string     `json:"key"`
	IndexSize int64      `json:"index_size"`
	IndexMod  int64      `json:"index_mod"`
	Complete  bool       `json:"complete"`
	Hints     []string   `json:"hints,omitempty"`
	Taken     int64      `json:"taken"`
	Patch     string     `json:"patch"`
	Untracked []string   `json:"untracked,omitempty"`
	Files     []snapMark `json:"files,omitempty"`
}

type snapMark struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
	Mod  int64  `json:"mod"`
	Gone bool   `json:"gone,omitempty"`
}

func snapDir(home string) string {
	return filepath.Join(home, "shell-snapshots")
}

func snapName(checkout, head, key string) string {
	return place.ShortHash(checkout+"\x00"+head+"\x00"+key) + ".json"
}

// snapRecent allows a file clock a couple of seconds ahead of this process.
func snapRecent(now, at time.Time) bool {
	if at.IsZero() || now.IsZero() {
		return false
	}
	d := now.Sub(at)
	return d >= -2*time.Second && d <= snapFresh
}

func pathInside(root, path string) bool {
	root = filepath.Clean(root)
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" {
		root = strings.ToLower(root)
		path = strings.ToLower(path)
	}
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func snapDirOK(dir string) bool {
	info, err := os.Lstat(dir)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

func sweepSnaps(dir string, now time.Time) {
	if !snapDirOK(dir) {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for i, e := range entries {
		if i >= 64 {
			return
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if now.Sub(info.ModTime()) > snapFresh {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

func indexMark(checkout string) (size, mod int64, ok bool) {
	dir, _, found := gitDirs(checkout)
	if !found {
		return 0, 0, false
	}
	info, err := os.Lstat(filepath.Join(dir, "index"))
	if err != nil || !info.Mode().IsRegular() {
		return 0, 0, false
	}
	return info.Size(), info.ModTime().UnixNano(), true
}

func changedPaths(patch string, untracked []string) ([]string, bool) {
	seen := map[string]bool{}
	var rels []string
	add := func(rel string) bool {
		rel = filepath.ToSlash(strings.TrimSpace(rel))
		if strings.ContainsAny(rel, "\"\\") {
			return false
		}
		if rel == "" || rel == "." || seen[rel] || !filepath.IsLocal(filepath.FromSlash(rel)) {
			return true
		}
		seen[rel] = true
		rels = append(rels, rel)
		return true
	}
	for _, line := range strings.Split(patch, "\n") {
		switch {
		case strings.HasPrefix(line, "+++ b/"):
			if !add(strings.TrimPrefix(line, "+++ b/")) {
				return nil, false
			}
		case strings.HasPrefix(line, "--- a/"):
			if !add(strings.TrimPrefix(line, "--- a/")) {
				return nil, false
			}
		case strings.HasPrefix(line, "Binary files ") && strings.Contains(line, " and b/") && strings.HasSuffix(line, " differ"):
			_, rest, ok := strings.Cut(line, " and b/")
			if ok && !add(strings.TrimSuffix(rest, " differ")) {
				return nil, false
			}
		}
	}
	for _, rel := range untracked {
		if !add(rel) {
			return nil, false
		}
	}
	return rels, true
}

func snapMarks(checkout, patch string, untracked []string) ([]snapMark, bool) {
	rels, ok := changedPaths(patch, untracked)
	if !ok || len(rels) > maxSnapMarks {
		return nil, false
	}
	marks := make([]snapMark, 0, len(rels))
	for _, rel := range rels {
		full := filepath.Join(filepath.Clean(checkout), filepath.FromSlash(rel))
		info, err := os.Lstat(full)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				marks = append(marks, snapMark{Path: rel, Gone: true})
				continue
			}
			return nil, false
		}
		if !info.Mode().IsRegular() {
			return nil, false
		}
		marks = append(marks, snapMark{Path: rel, Size: info.Size(), Mod: info.ModTime().UnixNano()})
	}
	return marks, true
}

func marksMatch(checkout string, marks []snapMark) bool {
	if len(marks) > maxSnapMarks {
		return false
	}
	for _, m := range marks {
		if m.Path == "" || strings.ContainsAny(m.Path, "\"\\") || !filepath.IsLocal(filepath.FromSlash(m.Path)) {
			return false
		}
		full := filepath.Join(filepath.Clean(checkout), filepath.FromSlash(m.Path))
		info, err := os.Lstat(full)
		if m.Gone {
			if err == nil || !errors.Is(err, os.ErrNotExist) {
				return false
			}
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() != m.Size || info.ModTime().UnixNano() != m.Mod {
			return false
		}
	}
	return true
}

func hintsCover(checkout string, dirs, saved []string) bool {
	want := cleanUntrackedHints(checkout, dirs)
	have := map[string]bool{}
	for _, hint := range saved {
		have[hint] = true
	}
	for _, hint := range want {
		if !have[hint] {
			return false
		}
	}
	return true
}

func storeSharedSnap(home, checkout, key string, shot treeShot) {
	if home == "" || key == "" || checkout == "" || !shot.ok || !shot.save {
		return
	}
	checkout = filepath.Clean(checkout)
	dir := snapDir(home)
	if pathInside(checkout, dir) {
		return
	}
	head := commitAtHead(checkout)
	size, mod, indexed := indexMark(checkout)
	if head == "" || !indexed {
		return
	}
	marks, ok := snapMarks(checkout, shot.patch, shot.untracked)
	if !ok {
		return
	}
	rec := snapRecord{
		Version:   snapVersion,
		Checkout:  checkout,
		Head:      head,
		Key:       key,
		IndexSize: size,
		IndexMod:  mod,
		Complete:  shot.complete,
		Hints:     shot.hints,
		Taken:     time.Now().UnixNano(),
		Patch:     base64.StdEncoding.EncodeToString([]byte(shot.patch)),
		Untracked: append([]string(nil), shot.untracked...),
		Files:     marks,
	}
	sweepSnaps(dir, time.Now())
	_ = writeSnap(filepath.Join(dir, snapName(checkout, head, key)), rec)
}

func loadSharedSnap(home, checkout, key string, dirs []string) (patch string, untracked []string, hit bool) {
	if home == "" || key == "" || checkout == "" {
		return "", nil, false
	}
	checkout = filepath.Clean(checkout)
	dir := snapDir(home)
	if pathInside(checkout, dir) {
		return "", nil, false
	}
	now := time.Now()
	sweepSnaps(dir, now)
	head := commitAtHead(checkout)
	size, mod, indexed := indexMark(checkout)
	if head == "" || !indexed {
		return "", nil, false
	}
	path := filepath.Join(dir, snapName(checkout, head, key))
	rec, ok := readSnap(path)
	if !ok || rec.Version != snapVersion || rec.Checkout != checkout || rec.Head != head || rec.Key != key {
		return "", nil, false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !snapRecent(now, time.Unix(0, rec.Taken)) || !snapRecent(now, info.ModTime()) {
		return "", nil, false
	}
	if rec.IndexSize != size || rec.IndexMod != mod {
		return "", nil, false
	}
	if !rec.Complete && !hintsCover(checkout, dirs, rec.Hints) {
		return "", nil, false
	}
	if !marksMatch(checkout, rec.Files) {
		return "", nil, false
	}
	raw, err := base64.StdEncoding.DecodeString(rec.Patch)
	if err != nil {
		return "", nil, false
	}
	return string(raw), append([]string(nil), rec.Untracked...), true
}

func readSnap(path string) (snapRecord, bool) {
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() || before.Size() > snapMax || before.Size() == 0 {
		return snapRecord{}, false
	}
	f, err := os.Open(path)
	if err != nil {
		return snapRecord{}, false
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) {
		return snapRecord{}, false
	}
	data, err := io.ReadAll(io.LimitReader(f, snapMax+1))
	if err != nil || int64(len(data)) > snapMax {
		return snapRecord{}, false
	}
	var rec snapRecord
	if json.Unmarshal(data, &rec) != nil {
		return snapRecord{}, false
	}
	return rec, true
}

func writeSnap(path string, rec snapRecord) error {
	data, err := json.Marshal(rec)
	if err != nil || len(data) > snapMax {
		return errors.New("snapshot too large")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if !snapDirOK(dir) {
		return errors.New("snapshot folder redirected")
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return errors.New("snapshot file redirected")
	}
	f, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmp)
		return errors.Join(werr, cerr)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
