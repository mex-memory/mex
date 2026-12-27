package index

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// LayerBudget is shared by all mined boundaries in one delivery or one
// background run. An unchanged source directory is checked just once, even
// for multiple prohibited destinations. Never load the repository-wide
// import graph. The zero value is the live hook budget.
type LayerBudget struct {
	seen    map[string]bool
	scope   int // most files and folders one layer may have
	entries int // files and folders left to read from disk
	rows    int // index rows left to read
	reads   int
}

// One layer can't use a whole budget, so an unverifiable one leaves room for
// the others. The caller's deadline still applies on top of these.
const (
	liveLayerEntries       = 2 << 10
	liveLayerScope         = 1536
	backgroundLayerEntries = 16 << 10
	backgroundLayerScope   = 4 << 10
)

// BackgroundLayerBudget is for the check stage, which no tool call waits on.
func BackgroundLayerBudget() LayerBudget {
	return newLayerBudget(backgroundLayerEntries, backgroundLayerScope)
}

// Index rows are much cheaper than disk entries. Counting them apart lets a
// layer be found too large without using up the disk budget of the rest.
func newLayerBudget(entries, scope int) LayerBudget {
	return LayerBudget{seen: map[string]bool{}, scope: scope, entries: entries, rows: 4 * entries}
}

type layerStamp struct {
	hash, mtime string
	size        int64
}

// Keep in sync with src/file-index/classify.ts. Missing or unparsed source
// can hide a reverse import, including ignored minified JavaScript.
func layerSource(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi", ".rs", ".cs":
		return true
	}
	return false
}

// ParsedHashMatches requires the bytes the parser saw. Unlike Exact, a
// pending line shift cannot establish that imports have stayed unchanged.
func (r *Reader) ParsedHashMatches(name, hash string) bool {
	_, row, miss := r.row(name)
	return miss == nil && len(hash) == 32 && row.hash.String == hash
}

// LayerCurrent checks only the source folder of a stored "no imports"
// result. The caller also binds that result to this exact index snapshot.
// A partial read cannot establish absence. No imports are parsed here.
func (r *Reader) LayerCurrent(scope string, budget *LayerBudget, deadline time.Time) bool {
	dir, ok := strings.CutSuffix(scope, "/**")
	if !ok || dir == "" || path.Clean(dir) != dir || dir == "." || dir == ".." ||
		strings.HasPrefix(dir, "/") || strings.HasPrefix(dir, "../") || strings.ContainsAny(dir, "*?{}[]\\:\x00") ||
		!time.Now().Before(deadline) {
		return false
	}
	if budget.seen == nil {
		*budget = newLayerBudget(liveLayerEntries, liveLayerScope)
	}
	if ok, seen := budget.seen[dir]; seen {
		return ok
	}
	budget.seen[dir] = false
	left := min(budget.scope, budget.entries)
	if left <= 0 || budget.rows <= 0 {
		return false
	}
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	files, ok := r.layerFiles(ctx, dir, left, budget)
	if !ok {
		return false
	}
	root, err := os.OpenRoot(r.root)
	if err != nil {
		return false
	}
	defer root.Close()
	touched, ok := budget.unchangedFiles(ctx, root, dir, left, files)
	budget.seen[dir] = ok && budget.sameBytes(root, touched, files) && ctx.Err() == nil
	return budget.seen[dir]
}

// Waiting on the disk, not the CPU, is what makes a cold or busy read slow,
// so this doesn't follow the number of processors.
const layerWorkers = 8

// inParallel calls do once for each i below n and waits for all of them.
func inParallel(n int, do func(i int)) {
	var next atomic.Int64
	run := func() {
		for i := int(next.Add(1)) - 1; i < n; i = int(next.Add(1)) - 1 {
			do(i)
		}
	}
	var wg sync.WaitGroup
	for range min(layerWorkers, n) - 1 {
		wg.Go(run)
	}
	run()
	wg.Wait()
}

// unchangedFiles walks dir and reports whether it still holds exactly the
// indexed files, at their indexed sizes. It returns the files whose timestamp
// moved, which only their bytes can still prove.
//
// The walk includes additions that an immutable snapshot cannot name. It is
// capped across all directories, including ignored files and dirs. Only an
// indexed file found unchanged is evidence. node_modules isn't read, so an
// indexed file inside one stays unmatched and fails the layer.
//
// Folders at one depth are read together, and a depth is judged only once all
// of it is read. So neither the answer nor the entries charged to the budget
// depend on which folder the disk returned first.
func (b *LayerBudget) unchangedFiles(ctx context.Context, root *os.Root, dir string, limit int, files map[string]layerStamp) ([]string, bool) {
	// Opening below the layer's own folder saves resolving its parents again
	// for every folder in it.
	layer, err := root.OpenRoot(dir)
	if err != nil {
		return nil, false
	}
	defer layer.Close()
	var left atomic.Int64
	left.Store(int64(limit))
	// Reads in flight can pass the limit together. One past it is the charge
	// for a layer that is too large, however far they got.
	defer func() { b.entries -= limit - int(max(left.Load(), -1)) }()

	found := make(map[string]bool, len(files))
	var touched []string
	for level := []string{dir}; len(level) > 0; {
		folders := make([]layerFolder, len(level))
		inParallel(len(level), func(i int) {
			folders[i] = readLayerFolder(ctx, layer, dir, level[i], files, &left)
		})
		if left.Load() < 0 || ctx.Err() != nil {
			return nil, false
		}
		level = nil
		for _, folder := range folders {
			if !folder.unchanged {
				return nil, false
			}
			for _, name := range folder.found {
				// A folder that changes while it is read can list a file
				// twice. Counting it twice would hide one that is gone.
				if found[name] {
					return nil, false
				}
				found[name] = true
			}
			touched = append(touched, folder.touched...)
			level = append(level, folder.dirs...)
		}
	}
	return touched, len(found) == len(files)
}

type layerFolder struct {
	dirs, touched, found []string // found: indexed files seen here
	unchanged            bool
}

// readLayerFolder runs beside others, so it only reads files. Names are
// relative to the checkout, as in the index.
func readLayerFolder(ctx context.Context, layer *os.Root, dir, folder string, files map[string]layerStamp, left *atomic.Int64) layerFolder {
	var out layerFolder
	room := left.Load()
	if room < 0 || ctx.Err() != nil {
		return out
	}
	at := "."
	if folder != dir {
		at = folder[len(dir)+1:]
	}
	d, err := layer.Open(at)
	if err != nil {
		return out
	}
	defer d.Close()
	children, err := d.ReadDir(int(room) + 1)
	if left.Add(-int64(len(children))) < 0 || (err != nil && err != io.EOF) {
		return out
	}
	for _, child := range children {
		if ctx.Err() != nil {
			return out
		}
		name := folder + "/" + child.Name()
		if child.IsDir() {
			if child.Name() != "node_modules" && child.Name() != ".git" {
				out.dirs = append(out.dirs, name)
			}
			continue
		}
		// A symlink or Windows junction can lead to source not read here.
		if !child.Type().IsRegular() {
			return out
		}
		stamp, exists := files[name]
		if !exists {
			// New source, or build output Git ignores, can hold a
			// reverse edge the index never saw.
			if layerSource(name) {
				return out
			}
			continue
		}
		info, err := child.Info()
		if err != nil || !info.Mode().IsRegular() || info.Size() != stamp.size {
			return out
		}
		if strconv.FormatInt(info.ModTime().UnixNano(), 10) != stamp.mtime {
			out.touched = append(out.touched, name)
		}
		out.found = append(out.found, name)
	}
	out.unchanged = true
	return out
}

// layerFiles reads what the index holds under dir. It fails when there are
// more than limit files, when there are none, or when the index lists a
// source file it couldn't parse.
func (r *Reader) layerFiles(ctx context.Context, dir string, limit int, budget *LayerBudget) (map[string]layerStamp, bool) {
	limit = min(limit, budget.rows)
	// Use the primary-key range directly. A non-matching glob must not
	// cause a fallback scan over every indexed path on Windows.
	prefix := dir + "/"
	rows, err := r.db.QueryContext(ctx, "SELECT path,coalesce(hash,''),mtime_ns,size,reason FROM paths WHERE path>=? AND path<? ORDER BY path LIMIT ?", prefix, prefix+"\U0010FFFF", limit+1)
	if err != nil {
		return nil, false
	}
	defer rows.Close()
	files := map[string]layerStamp{}
	for scanned := 0; rows.Next(); scanned++ {
		budget.rows--
		var name string
		var reason sql.NullString
		var stamp layerStamp
		if err := rows.Scan(&name, &stamp.hash, &stamp.mtime, &stamp.size, &reason); err != nil || scanned == limit {
			return nil, false
		}
		if layerSource(name) && (reason.Valid || stamp.hash == "") {
			return nil, false
		}
		// Discovery records ignored source maps before stat, so their
		// zeroes are placeholders. They still consume both scan budgets.
		// Other assets and any real timestamps keep the usual checks.
		if reason.String == "ignored" && strings.HasSuffix(name, ".map") && stamp.hash == "" && stamp.size == 0 && stamp.mtime == "0" {
			continue
		}
		files[name] = stamp
	}
	return files, rows.Err() == nil && len(files) > 0
}

// layerReads is the most touched files one budget may read.
const layerReads = 8

// Files that were merely touched can still match the snapshot. Bound these
// exceptional content reads separately from the normal metadata checks. When
// some can't be read, reading the others proves nothing, so none are.
func (b *LayerBudget) sameBytes(root *os.Root, touched []string, files map[string]layerStamp) bool {
	if len(touched) > layerReads-b.reads {
		return false
	}
	for _, name := range touched {
		if stamp := files[name]; stamp.size > 256<<10 || stamp.size < 0 || len(stamp.hash) != 32 {
			return false
		}
	}
	b.reads += len(touched)
	var differs atomic.Bool
	inParallel(len(touched), func(i int) {
		if !matchesStamp(root, touched[i], files[touched[i]]) {
			differs.Store(true)
		}
	})
	return !differs.Load()
}

func matchesStamp(root *os.Root, name string, stamp layerStamp) bool {
	f, err := root.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, stamp.size+1))
	return err == nil && n == stamp.size && hex.EncodeToString(h.Sum(nil))[:32] == stamp.hash
}
