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
	// Include additions that an immutable snapshot cannot name. ReadDir
	// is capped across all directories, including ignored files and dirs.
	// Only an indexed file found unchanged is evidence. node_modules isn't
	// read, so an indexed file inside one stays unmatched and fails the layer.
	dirs := []string{dir}
	for len(dirs) > 0 {
		last := len(dirs) - 1
		folder := dirs[last]
		dirs = dirs[:last]
		if ctx.Err() != nil {
			return false
		}
		d, err := root.Open(folder)
		if err != nil {
			return false
		}
		children, err := d.ReadDir(left + 1)
		d.Close()
		left -= len(children)
		budget.entries -= len(children)
		if (err != nil && err != io.EOF) || left < 0 {
			return false
		}
		for _, child := range children {
			if ctx.Err() != nil {
				return false
			}
			name := folder + "/" + child.Name()
			if child.IsDir() {
				if child.Name() != "node_modules" && child.Name() != ".git" {
					dirs = append(dirs, name)
				}
				continue
			}
			// A symlink or Windows junction can lead to source not read here.
			if !child.Type().IsRegular() {
				return false
			}
			stamp, exists := files[name]
			if !exists {
				// New source, or build output Git ignores, can hold a
				// reverse edge the index never saw.
				if layerSource(name) {
					return false
				}
				continue
			}
			info, err := child.Info()
			if err != nil || !info.Mode().IsRegular() || info.Size() != stamp.size {
				return false
			}
			if strconv.FormatInt(info.ModTime().UnixNano(), 10) != stamp.mtime && !budget.sameBytes(root, name, stamp) {
				return false
			}
			delete(files, name)
		}
	}
	budget.seen[dir] = len(files) == 0 && ctx.Err() == nil
	return budget.seen[dir]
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

// A file that was merely touched can still match the snapshot. Bound the
// exceptional content reads separately from the normal metadata checks.
func (b *LayerBudget) sameBytes(root *os.Root, name string, stamp layerStamp) bool {
	if b.reads >= 8 || stamp.size > 256<<10 || stamp.size < 0 || len(stamp.hash) != 32 {
		return false
	}
	b.reads++
	f, err := root.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, stamp.size+1))
	return err == nil && n == stamp.size && hex.EncodeToString(h.Sum(nil))[:32] == stamp.hash
}
