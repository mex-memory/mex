package index

import (
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

type layerFixture struct {
	*Reader
	t testing.TB
}

func newLayerFixture(t testing.TB) layerFixture {
	t.Helper()
	root := t.TempDir()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "index.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`CREATE TABLE paths(path TEXT PRIMARY KEY, hash TEXT, lang TEXT, is_test INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, reason TEXT, name TEXT NOT NULL) WITHOUT ROWID`); err != nil {
		t.Fatal(err)
	}
	return layerFixture{&Reader{db: db, root: root}, t}
}

func (f layerFixture) write(names ...string) {
	f.t.Helper()
	made := map[string]bool{}
	for _, name := range names {
		file := filepath.Join(f.root, filepath.FromSlash(name))
		if dir := filepath.Dir(file); !made[dir] {
			made[dir] = true
			if err := os.MkdirAll(dir, 0o700); err != nil {
				f.t.Fatal(err)
			}
		}
		if err := os.WriteFile(file, []byte("x\n"), 0o600); err != nil {
			f.t.Fatal(err)
		}
	}
}

// index records files already on disk. A nil reason means they were parsed.
func (f layerFixture) index(reason any, names ...string) {
	f.t.Helper()
	tx, err := f.db.Begin()
	if err != nil {
		f.t.Fatal(err)
	}
	defer tx.Rollback()
	for _, name := range names {
		info, err := os.Stat(filepath.Join(f.root, filepath.FromSlash(name)))
		if err != nil {
			f.t.Fatal(err)
		}
		if _, err := tx.Exec("INSERT INTO paths VALUES(?,'hash','ts',0,?,?,?,?)", name, info.Size(), strconv.FormatInt(info.ModTime().UnixNano(), 10), reason, filepath.Base(name)); err != nil {
			f.t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		f.t.Fatal(err)
	}
}

// layer writes and indexes count files directly in dir.
func (f layerFixture) layer(dir string, count int) {
	f.t.Helper()
	names := make([]string, count)
	for i := range names {
		names[i] = fmt.Sprintf("%s/f%04d.ts", dir, i)
	}
	f.write(names...)
	f.index(nil, names...)
}

func (f layerFixture) want(budget *LayerBudget, dir string, want bool) {
	f.t.Helper()
	if got := f.LayerCurrent(dir+"/**", budget, time.Now().Add(time.Minute)); got != want {
		f.t.Fatalf("%s: current = %v, want %v (budget %d entries, %d rows)", dir, got, want, budget.entries, budget.rows)
	}
}

// The shape of a real monorepo: 13 layers, 4,611 entries, the largest 1,172.
func TestLayerBudgetsOnAMonorepo(t *testing.T) {
	f := newLayerFixture(t)
	sizes := []int{1172, 293, 286, 286, 286, 286, 286, 286, 286, 286, 286, 286, 286}
	for i, size := range sizes {
		f.layer(fmt.Sprintf("pkg%02d", i), size)
	}
	background := BackgroundLayerBudget()
	for i := range sizes {
		f.want(&background, fmt.Sprintf("pkg%02d", i), true)
	}
	if spent := backgroundLayerEntries - background.entries; spent != 4611 {
		t.Fatalf("background spent %d entries", spent)
	}
	// A repeated layer comes from the cache.
	f.want(&background, "pkg00", true)
	if spent := backgroundLayerEntries - background.entries; spent != 4611 {
		t.Fatalf("a cached layer was read again: %d entries", spent)
	}
	// The live budget takes the largest layer and some others, not all.
	var live LayerBudget
	for i := range sizes {
		f.want(&live, fmt.Sprintf("pkg%02d", i), i < 4)
	}
	if live.entries < 0 {
		t.Fatalf("live budget overspent: %d", live.entries)
	}
}

func TestOversizedLayerLeavesRoomForOthers(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("big", 12)
	f.layer("a", 5)
	f.layer("b", 5)
	f.layer("c", 5)
	f.layer("d", 5)
	// Few indexed files, but more on disk than one layer may have.
	f.layer("assets", 1)
	for i := range 12 {
		f.write(fmt.Sprintf("assets/i%02d.png", i))
	}
	budget := newLayerBudget(20, 8)
	f.want(&budget, "big", false)
	if budget.entries != 20 || budget.rows != 80-9 {
		t.Fatalf("index rows alone should reject it: %+v", budget)
	}
	f.want(&budget, "assets", false)
	if budget.entries != 20-9 {
		t.Fatalf("one layer read past its limit: %+v", budget)
	}
	f.want(&budget, "a", true)
	f.want(&budget, "b", true)
	// One entry left: too little to verify, so unknown, and not spent.
	f.want(&budget, "c", false)
	if budget.entries != 1 {
		t.Fatalf("a layer that can't fit was charged: %+v", budget)
	}
	f.want(&budget, "a", true)
	f.want(&budget, "d", false)
}

func TestLayerIndexRowsAreBounded(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("first", 2)
	f.layer("last", 2)
	for i := range 10 {
		f.layer(fmt.Sprintf("big%d", i), 12)
	}
	budget := newLayerBudget(8, 8)
	f.want(&budget, "first", true)
	for i := range 10 {
		f.want(&budget, fmt.Sprintf("big%d", i), false)
	}
	// A query reads at most one row past its limit.
	if budget.rows > 0 || budget.rows < -1 {
		t.Fatalf("rows were not bounded: %+v", budget)
	}
	f.want(&budget, "last", false)
	f.want(&budget, "first", true)
}

func TestUnindexedFilesNeverProveALayer(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(layerFixture)
		want  bool
	}{
		{"indexed only", func(layerFixture) {}, true},
		{"installed packages beside it", func(f layerFixture) { f.write("src/node_modules/p/index.js") }, true},
		{"unindexed asset", func(f layerFixture) { f.write("src/logo.png") }, true},
		{"ignored build output", func(f layerFixture) { f.write("src/dist/a.js") }, false},
		{"new source", func(f layerFixture) { f.write("src/new.ts") }, false},
		{"new source in another language", func(f layerFixture) { f.write("src/tool.py") }, false},
		{"indexed file in node_modules", func(f layerFixture) {
			f.write("src/node_modules/p/index.js")
			f.index(nil, "src/node_modules/p/index.js")
		}, false},
		{"source that failed to parse", func(f layerFixture) {
			f.write("src/bad.ts")
			f.index("parse failed", "src/bad.ts")
		}, false},
		{"source too big to parse", func(f layerFixture) {
			f.write("src/big.js")
			f.index("too big", "src/big.js")
		}, false},
		{"indexed file gone", func(f layerFixture) {
			if err := os.Remove(filepath.Join(f.root, "src", "f0000.ts")); err != nil {
				f.t.Fatal(err)
			}
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newLayerFixture(t)
			f.layer("src", 2)
			tc.setup(f)
			var budget LayerBudget
			f.want(&budget, "src", tc.want)
		})
	}
	t.Run("only installed packages", func(t *testing.T) {
		f := newLayerFixture(t)
		f.write("src/node_modules/p/index.js")
		var budget LayerBudget
		f.want(&budget, "src", false)
	})
}

// The discovery pass does not stat these files. Match the row emitted
// by file-index/batch.ts, including the absent hash and zero timestamps.
func (f layerFixture) placeholder(name, reason string) {
	f.t.Helper()
	f.write(name)
	if _, err := f.db.Exec("INSERT INTO paths VALUES(?,NULL,NULL,0,0,'0',?,?)", name, reason, filepath.Base(name)); err != nil {
		f.t.Fatal(err)
	}
}

func TestLayerIgnoredMapsKeepBothBudgetsBounded(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("lib", 1)
	f.placeholder("lib/core.js.map", "ignored")
	f.placeholder("lib/entry.js.map", "ignored")
	budget := newLayerBudget(10, 3)
	f.want(&budget, "lib", true)
	if budget.entries != 7 || budget.rows != 37 {
		t.Fatalf("ignored source maps went uncounted: %+v", budget)
	}

	// Both maps sort before the source. Skipping a placeholder must
	// never hide the sentinel row that proves the layer is too large.
	small := newLayerBudget(10, 2)
	f.want(&small, "lib", false)
	if small.entries != 10 || small.rows != 37 {
		t.Fatalf("oversized index walked the disk: %+v", small)
	}
	f.placeholder("empty/bundle.js.map", "ignored")
	f.want(&budget, "empty", false)
}

func TestLayerPlaceholderExemptionIsNarrow(t *testing.T) {
	for _, tc := range []struct{ name, reason string }{
		{"source.min.js", "ignored"}, {"bundle.js.map", "unreadable"},
		{"package-lock.json", "ignored"}, {"logo.png", "binary"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newLayerFixture(t)
			f.layer("lib", 1)
			f.placeholder("lib/"+tc.name, tc.reason)
			f.want(&LayerBudget{}, "lib", false)
		})
	}
}

func TestLayerStillChecksSourceMapsWithRealStamps(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("lib", 1)
	f.write("lib/core.js.map")
	f.index("ignored", "lib/core.js.map")
	f.want(&LayerBudget{}, "lib", true)
	if err := os.WriteFile(filepath.Join(f.root, "lib", "core.js.map"), []byte("updated\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.want(&LayerBudget{}, "lib", false)
}

func TestLayerCoversEveryIndexedLanguage(t *testing.T) {
	f := newLayerFixture(t)
	for i, ext := range []string{"ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "PYI", "rs", "cs"} {
		dir := fmt.Sprintf("lib%02d", i)
		f.layer(dir, 1)
		name := dir + "/added." + ext
		f.write(name)
		f.want(&LayerBudget{}, dir, false)
		f.index("parse failed", name)
		f.want(&LayerBudget{}, dir, false)
	}
	f.layer("hashless", 1)
	if _, err := f.db.Exec("UPDATE paths SET hash=NULL WHERE path='hashless/f0000.ts'"); err != nil {
		t.Fatal(err)
	}
	f.want(&LayerBudget{}, "hashless", false)
}

// nested spreads count files over folders three deep, as real packages do,
// with an image folder the index doesn't list. It returns the file names.
func (f layerFixture) nested(dir string, count int) []string {
	f.t.Helper()
	names := make([]string, count)
	for i := range names {
		names[i] = fmt.Sprintf("%s/a%d/b%d/c%d/f%04d.ts", dir, i%5, i%35, i%245, i)
	}
	f.write(names...)
	f.index(nil, names...)
	f.write(dir + "/a0/images/logo.png")
	return names
}

// parsed stores the hash the indexer gives the bytes that write puts on disk.
func (f layerFixture) parsed() {
	f.t.Helper()
	if _, err := f.db.Exec("UPDATE paths SET hash=?", fmt.Sprintf("%x", sha256.Sum256([]byte("x\n")))[:32]); err != nil {
		f.t.Fatal(err)
	}
}

func (f layerFixture) touch(names ...string) {
	f.t.Helper()
	earlier := time.Now().Add(-time.Hour)
	for _, name := range names {
		if err := os.Chtimes(filepath.Join(f.root, filepath.FromSlash(name)), earlier, earlier); err != nil {
			f.t.Fatal(err)
		}
	}
}

// The answer and the budget left for other layers must not depend on which
// folder the disk returned first.
func TestNestedLayerIsRepeatable(t *testing.T) {
	f := newLayerFixture(t)
	names := f.nested("app", 1172)
	// 1172 files in 5+35+245 folders, and the image in its own folder.
	const entries = 1172 + 285 + 2
	for range 20 {
		var budget LayerBudget
		f.want(&budget, "app", true)
		if spent := liveLayerEntries - budget.entries; spent != entries {
			t.Fatalf("spent %d entries, want %d", spent, entries)
		}
	}
	// A stale file is as deep as files go, so the whole layer is read first.
	if err := os.WriteFile(filepath.Join(f.root, filepath.FromSlash(names[611])), []byte("longer\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 20 {
		var budget LayerBudget
		f.want(&budget, "app", false)
		if spent := liveLayerEntries - budget.entries; spent != entries {
			t.Fatalf("a stale layer spent %d entries, want %d", spent, entries)
		}
	}
}

func TestOversizedNestedLayerHasAFixedCharge(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("wide", 1)
	for i := range 40 {
		for j := range 10 {
			f.write(fmt.Sprintf("wide/d%02d/i%d.png", i, j))
		}
	}
	f.layer("small", 5)
	for range 20 {
		budget := newLayerBudget(200, 100)
		f.want(&budget, "wide", false)
		if budget.entries != 200-101 {
			t.Fatalf("oversized layer left %d entries", budget.entries)
		}
		f.want(&budget, "small", true)
	}
}

func TestNestedLayerFindsOneChange(t *testing.T) {
	const count = 60
	change := func(what func(file string) error) func(layerFixture, string) {
		return func(f layerFixture, name string) {
			f.t.Helper()
			if err := what(filepath.Join(f.root, filepath.FromSlash(name))); err != nil {
				f.t.Fatal(err)
			}
		}
	}
	for name, apply := range map[string]func(layerFixture, string){
		"gone":         change(os.Remove),
		"resized":      change(func(file string) error { return os.WriteFile(file, []byte("more\n"), 0o600) }),
		"new source":   change(func(file string) error { return os.WriteFile(file+".py", []byte("x\n"), 0o600) }),
		"now a folder": change(func(file string) error { return errors.Join(os.Remove(file), os.Mkdir(file, 0o700)) }),
		// One file gone and one added leaves the count the same.
		"renamed": change(func(file string) error { return os.Rename(file, file+".md") }),
		"same size, other bytes": func(f layerFixture, name string) {
			change(func(file string) error { return os.WriteFile(file, []byte("y\n"), 0o600) })(f, name)
			f.touch(name)
		},
	} {
		t.Run(name, func(t *testing.T) {
			for _, at := range []int{0, count / 2, count - 1} {
				f := newLayerFixture(t)
				names := f.nested("app", count)
				f.parsed()
				f.want(&LayerBudget{}, "app", true)
				apply(f, names[at])
				f.want(&LayerBudget{}, "app", false)
			}
		})
	}
}

func TestNestedLayerRejectsALink(t *testing.T) {
	f := newLayerFixture(t)
	f.nested("app", 10)
	f.write("elsewhere/hidden.ts")
	if err := os.Symlink(filepath.Join(f.root, "elsewhere"), filepath.Join(f.root, "app", "a1", "linked")); err != nil {
		t.Skip("symlinks need a privilege here:", err)
	}
	f.want(&LayerBudget{}, "app", false)
}

func TestTouchedFilesAreProvenByTheirBytes(t *testing.T) {
	f := newLayerFixture(t)
	names := f.nested("app", 60)
	f.layer("other", 1)
	f.parsed()
	f.touch(append(names[:layerReads:layerReads], "other/f0000.ts")...)
	for range 20 {
		var budget LayerBudget
		f.want(&budget, "app", true)
		// The reads are used up, so the next touched file stays unknown.
		f.want(&budget, "other", false)
	}
	// One more than can be read proves nothing, so it uses no reads.
	f.touch(names[layerReads])
	var budget LayerBudget
	f.want(&budget, "app", false)
	if budget.reads != 0 {
		t.Fatalf("read %d files that could not decide it", budget.reads)
	}
	f.want(&budget, "other", true)
}

func BenchmarkNestedLayer(b *testing.B) {
	f := newLayerFixture(b)
	f.nested("app", 1172)
	for b.Loop() {
		f.want(&LayerBudget{}, "app", true)
	}
}

func TestLayerPastDeadlineIsUnknown(t *testing.T) {
	f := newLayerFixture(t)
	f.layer("src", 1)
	for name, budget := range map[string]LayerBudget{"live": {}, "background": BackgroundLayerBudget()} {
		if f.LayerCurrent("src/**", &budget, time.Now().Add(-time.Second)) {
			t.Errorf("%s: accepted after its deadline", name)
		}
	}
}
