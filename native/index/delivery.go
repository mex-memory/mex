package index

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
)

// LayerBudget is shared by all mined boundaries in one delivery. An
// unchanged source directory is checked just once, even for multiple
// prohibited destinations. Never load the repository-wide import graph.
type LayerBudget struct {
	seen      map[string]bool
	remaining int
	reads     int
}

const maxLayerEntries = 512

type layerStamp struct {
	hash, mtime string
	size        int64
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
		budget.seen = map[string]bool{}
		budget.remaining = maxLayerEntries
	}
	if ok, seen := budget.seen[dir]; seen {
		return ok
	}
	budget.seen[dir] = false
	if budget.remaining <= 0 {
		return false
	}
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	// Use the primary-key range directly. A non-matching glob must not
	// cause a fallback scan over every indexed path on Windows.
	prefix := dir + "/"
	rows, err := r.db.QueryContext(ctx, "SELECT path,coalesce(hash,''),mtime_ns,size FROM paths WHERE path>=? AND path<? ORDER BY path LIMIT ?", prefix, prefix+"\U0010FFFF", budget.remaining+1)
	if err != nil {
		return false
	}
	defer rows.Close()
	files := map[string]layerStamp{}
	for rows.Next() {
		var name string
		var stamp layerStamp
		if err := rows.Scan(&name, &stamp.hash, &stamp.mtime, &stamp.size); err != nil || len(files) == budget.remaining {
			budget.remaining = 0
			return false
		}
		files[name] = stamp
	}
	if rows.Err() != nil || len(files) == 0 {
		return false
	}
	root, err := os.OpenRoot(r.root)
	if err != nil {
		return false
	}
	defer root.Close()
	// Include additions that an immutable snapshot cannot name. ReadDir
	// is capped across all directories, including ignored files and dirs.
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
		children, err := d.ReadDir(budget.remaining + 1)
		d.Close()
		budget.remaining -= len(children)
		if (err != nil && err != io.EOF) || budget.remaining < 0 {
			return false
		}
		for _, child := range children {
			if ctx.Err() != nil {
				return false
			}
			name := folder + "/" + child.Name()
			if child.Type()&os.ModeSymlink != 0 {
				return false
			}
			if child.IsDir() {
				if child.Name() != "node_modules" && child.Name() != ".git" {
					dirs = append(dirs, name)
				}
				continue
			}
			stamp, exists := files[name]
			if !exists {
				// A new source can introduce a reverse edge before indexing.
				switch strings.ToLower(path.Ext(name)) {
				case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs":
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
