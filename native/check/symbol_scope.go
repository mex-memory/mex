package check

import (
	"encoding/json"
	"path"
	"strings"
)

// A learned symbol can have a directory scope or several exact companion
// paths. Preserve its confirmation across equivalent rebuilds only when
// both the indexed membership and the live files can be bound to the key.
// Keep the index generation for large, nested or incomplete scopes.
func (ev *Evaluator) symbolScopeInput(e *Entry, glob, fallback string) string {
	if !e.pinsSymbols() || ev.index == nil || ev.files.root == nil || ev.indexBehindHead() || !safeRelative(glob) {
		return fallback
	}
	dir, folder := strings.CutSuffix(glob, "/**")
	if strings.ContainsAny(dir, "*?[]{}") {
		return fallback
	}
	backed, scopes := false, 0
	for _, c := range e.Checks {
		if c.Kind == "scope" {
			scopes++
		}
		if c.Kind == "symbol" && c.Role == Supporting && (!folder || path.Dir(str(c.Target, "file")) == dir) {
			backed = true
		}
	}
	if !backed || folder && scopes != 1 || scopes > 8 {
		return fallback
	}
	ix, ok := ev.index.(interface {
		PathsMatching(string, int) ([]string, bool, error)
	})
	if !ok {
		return fallback
	}
	const limit = 24
	paths, more, err := ix.PathsMatching(glob, limit)
	if err != nil || more || len(paths) == 0 || len(paths) > limit {
		return fallback
	}
	files := []string{glob}
	if folder {
		d, err := ev.files.root.Open(dir)
		if err != nil {
			return fallback
		}
		entries, err := d.ReadDir(limit + 1)
		d.Close()
		if err != nil || len(entries) > limit {
			return fallback
		}
		files = nil
		for _, entry := range entries {
			if !entry.Type().IsRegular() {
				return fallback
			}
			files = append(files, dir+"/"+entry.Name())
		}
	}
	// Include unindexed siblings too. An added or removed file must change
	// the key even in the window before the next index refresh.
	contents := map[string]string{}
	remaining := int64(1 << 20)
	for _, file := range files {
		base := strings.ToLower(path.Base(file))
		if strings.HasPrefix(base, ".") || languageOf(file) == langOther && !strings.HasSuffix(base, ".md") && !strings.HasSuffix(base, ".rst") && base != "py.typed" {
			return fallback
		}
		r, ok := ev.files.cache[file]
		if !ok {
			bounded := *ev.files
			bounded.maxBytes = min(remaining, deliveryFileBytes)
			if ev.files.maxBytes > 0 {
				bounded.maxBytes = min(bounded.maxBytes, ev.files.maxBytes)
			}
			if bounded.maxBytes <= 0 {
				return fallback
			}
			r = bounded.load(file)
			if r.err == nil {
				ev.files.cache[file] = r
			}
		}
		remaining -= int64(len(r.data))
		if r.err != nil || len(r.data) > deliveryFileBytes || remaining < 0 {
			return fallback
		}
		contents[file] = r.hash
	}
	for _, file := range paths {
		if contents[file] == "" {
			return fallback
		}
	}
	data, err := json.Marshal([]any{glob, paths, contents})
	if err != nil {
		return fallback
	}
	return "symbol scope v1 " + hashBytes(data)
}
