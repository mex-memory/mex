// Package record owns hooks.db writes and read-only access to Node's record.db.
// Errors are returned to the hook caller, which must allow the agent call on failure.
package record

import (
	"bytes"
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/sqliteuri"
	"github.com/mex-memory/mex/native/record/place"
	"modernc.org/sqlite"
)

const SchemaVersion = 20

// Node adds record.db columns this reader does not use. Keep this at Node's RECORD_SCHEMA_VERSION.
const RecordSchemaVersion = 9
const ReaderBusyTimeoutMS = 10
const WriterBusyTimeoutMS = 200
const WriterOperationTimeout = 250 * time.Millisecond
const ReaderOperationTimeout = 100 * time.Millisecond

// budget is how long one call may wait. Ordinary openers use hookBudget;
// counter capture uses its smaller deadline. Correctness tests can pass a
// wider budget without changing either production path.
type budget struct{ writerBusy, writer, reader time.Duration }

var hookBudget = budget{time.Duration(WriterBusyTimeoutMS) * time.Millisecond, WriterOperationTimeout, ReaderOperationTimeout}

// UseBehaviorTestBudget is for test binaries that check what a hook delivers,
// not how fast: it lifts the per-operation deadline to seconds and keeps the
// production lock wait, so fail-open tests still mean what they say. A busy
// machine (other suites, a virus scan) can stall one commit past 250 ms; a
// behavior test would then measure the machine. Production never calls it.
func UseBehaviorTestBudget() {
	hookBudget = budget{hookBudget.writerBusy, 5 * time.Second, 2 * time.Second}
}

//go:embed schema/hooks/*.sql
var schemas embed.FS

var hookMigrationFiles = [...]string{
	"0001_init.sql", "0002_delivery.sql", "0003_followups.sql", "0004_rendering.sql",
	"0005_probes.sql", "0006_intent.sql", "0007_surfaces.sql", "0008_search_answers.sql",
	"0009_budget_lanes.sql", "0010_false_send_counts.sql", "0011_ledger_settlements.sql", "0012_ledger_pricing.sql",
	"0013_ledger_session_metrics.sql", "0014_output_levers.sql", "0015_journal_edits.sql",
	"0016_stop_evidence.sql",
	"0017_session_activity.sql",
	"0018_runner_parts.sql",
	"0019_rule_use.sql",
	"0020_activity_projection.sql",
}

type migration struct {
	version int
	sql     string
}

func schemaVersion(ctx context.Context, db *sql.DB) (int, error) {
	var version int
	err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version)
	return version, err
}

func futureSchema(file string, version int, known ...int) error {
	supported := SchemaVersion
	if len(known) > 0 {
		supported = known[0]
	}
	return fmt.Errorf("%s schema version %d is newer than supported version %d; refusing to write; upgrade MEX", file, version, supported)
}

// Each numbered migration has its own transaction including user_version.
func migrate(ctx context.Context, db *sql.DB, migrations []migration) error {
	version, err := schemaVersion(ctx, db)
	if err != nil {
		return err
	}
	if version > SchemaVersion {
		return futureSchema("hooks.db", version)
	}
	for _, step := range migrations {
		if step.version <= version {
			continue
		}
		conn, err := db.Conn(ctx)
		if err != nil {
			return err
		}
		err = func() error {
			defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
			if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
				return err
			}

			var current int
			if err := conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
				return err
			}
			if current > SchemaVersion {
				return futureSchema("hooks.db", current)
			}
			version = current
			if current < step.version {
				if step.version != current+1 {
					return fmt.Errorf("missing hooks.db migration %d", current+1)
				}
				sqlText := step.sql
				if current == 19 && step.version == 20 {
					// Early dashboard builds used 19 for activity before rule use landed.
					// Upgrade either layout without discarding sessions or usage history.
					var preview bool
					if err := conn.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_profiles') AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='rule_use_ends')").Scan(&preview); err != nil {
						return err
					}
					if preview {
						raw, err := schemas.ReadFile("schema/hooks/0019_rule_use.sql")
						if err != nil {
							return err
						}
						sqlText = string(raw)
					}
				}
				if _, err := conn.ExecContext(ctx, sqlText); err != nil {
					return err
				}
				if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version=%d", step.version)); err != nil {
					return err
				}
				version = step.version
			}
			_, err := conn.ExecContext(ctx, "COMMIT")
			return err
		}()
		_ = conn.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

// A genuinely empty database has no intermediate versions to preserve. Build
// the same embedded schema atomically, avoiding a commit per first-use migration. An
// existing store still upgrades one numbered transaction at a time.
func initializeEmptyHooks(ctx context.Context, db *sql.DB, steps []migration) (bool, error) {
	conn, err := db.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return false, err
	}

	var current int
	if err = conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&current); err != nil {
		return false, err
	}
	if current > SchemaVersion {
		return false, futureSchema("hooks.db", current)
	}
	if current != 0 {
		return false, nil
	}
	var populated bool
	if err = conn.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%')`).Scan(&populated); err != nil {
		return false, err
	}
	if populated {
		return false, nil
	}
	if len(steps) != SchemaVersion {
		return false, errors.New("incomplete initial hooks schema")
	}
	for i, step := range steps {
		if step.version != i+1 {
			return false, errors.New("unordered initial hooks schema")
		}
		if _, err = conn.ExecContext(ctx, step.sql); err != nil {
			return false, err
		}
	}
	if _, err = conn.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version=%d", SchemaVersion)); err != nil {
		return false, err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err == nil, err
}

func openDatabase(path string, readOnly bool) (*sql.DB, error) {
	busyTimeout := WriterBusyTimeoutMS
	if readOnly {
		busyTimeout = ReaderBusyTimeoutMS
	}
	return openDatabaseWithBusyTimeout(path, readOnly, busyTimeout)
}

func databaseURI(path string) (url.URL, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return url.URL{}, err
	}
	return sqliteuri.File(absolute), nil
}

func openDatabaseWithBusyTimeout(path string, readOnly bool, busyTimeout int) (*sql.DB, error) {
	mode := "rwc"
	if readOnly {
		mode = "ro"
	}
	return openDatabaseMode(path, mode, busyTimeout)
}

func openDatabaseMode(path, mode string, busyTimeout int) (*sql.DB, error) {
	readOnly := mode == "ro"
	uri, err := databaseURI(path)
	if err != nil {
		return nil, err
	}
	query := url.Values{}
	query.Set("mode", mode)
	query.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", busyTimeout))
	query.Add("_pragma", "foreign_keys(1)")
	if readOnly {
		query.Add("_pragma", "query_only(1)")
	} else {
		// WAL with NORMAL sync: commits don't wait on a disk flush while holding the
		// write lock, so concurrent hooks don't starve on a busy disk. A process crash
		// loses nothing; only a power loss can drop the last few receipts.
		query.Add("_pragma", "synchronous(1)")
	}
	uri.RawQuery = query.Encode()
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return db, nil
}

func openHeaderReader(path string) (*sql.DB, error) {
	uri, err := databaseURI(path)
	if err != nil {
		return nil, err
	}
	// This private connection only reads the header. mode=ro enforces its
	// read-only access; the default zero busy timeout fails immediately.
	uri.RawQuery = "mode=ro"
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	return db, nil
}

type Hooks struct {
	directory        string
	newID            func() (string, error)      // deterministic receipt identities in fixtures
	Trace            func(string, time.Duration) // explicit diagnostics only
	db               *sql.DB
	budget           budget
	connectionBusyMS int
	counterOnly      bool
	counterReader    *sql.DB
}

func OpenHooks(location Location) (*Hooks, error) {
	return openHooks(location, hookBudget)
}

// prepareBudget is for creating or migrating the store outside a hook call,
// where nothing waits on the answer.
var prepareBudget = budget{5 * time.Second, 10 * time.Second, 10 * time.Second}

// PrepareHooks creates or migrates hooks.db with a generous budget and closes
// it. A hook call that finds the store ready only opens it; one that has to
// create it pays the schema inside its own deadline and may fail open.
func PrepareHooks(location Location) error {
	h, err := openHooks(location, prepareBudget)
	if err != nil {
		return err
	}
	return h.Close()
}

// commandBudget is for a command a person runs, such as `mex pause`. No agent
// call waits on it, so a busy machine gets seconds before it fails.
var commandBudget = budget{1500 * time.Millisecond, 2 * time.Second, 2 * time.Second}

// OpenHooksForCommand opens hooks.db for a command a person runs. Live hooks
// use OpenHooks, whose budget keeps an agent's tool call fast.
func OpenHooksForCommand(location Location) (*Hooks, error) {
	return openHooks(location, commandBudget)
}

// OpenHooksUnhurried opens hooks.db for MEX's own runs, which nothing waits
// on, with the generous budget PrepareHooks uses. The first open of a record
// creates the schema, and on a busy machine that alone can outlast a hook's
// 250 ms.
func OpenHooksUnhurried(location Location) (*Hooks, error) {
	return openHooks(location, prepareBudget)
}

func openHooks(location Location, limits budget) (*Hooks, error) {
	return openHookDatabase(location, limits, false)
}

func openHookDatabase(location Location, limits budget, counterOnly bool) (*Hooks, error) {
	busyTimeout := WriterBusyTimeoutMS
	if counterOnly {
		busyTimeout = 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), limits.writer)
	defer cancel()
	return openHookDatabaseWithin(ctx, location, limits, counterOnly, busyTimeout)
}

// A hooks.db that isn't a database, or whose structure SQLite can't read,
// would turn MEX off in every later session. It is set aside (kept, never
// deleted) and a fresh one is made in the same call.
func openHookDatabaseWithin(ctx context.Context, location Location, limits budget, counterOnly bool, busyTimeout int) (*Hooks, error) {
	if location.Directory == "" {
		location.Directory = filepath.Dir(location.Hooks)
	}
	// A whole, current store needs no recovery, so it opens without the
	// recovery lock. That lock is held through the header read's busy
	// retries; with every hook taking it, hooks started together queued on
	// it and ran out of time ("record-open"). Anything else, a store to
	// create, migrate or set aside, takes the lock as before.
	// Busy means the store is live. Anything else, such as a store set
	// aside a moment ago, is for the locked open below to judge.
	hooks, err := openCurrentHooks(ctx, location, limits, counterOnly, busyTimeout)
	if err == nil || lockedDatabase(err) {
		return hooks, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	lock, err := lockHooksOpen(ctx, location.Hooks)
	if err != nil {
		return nil, err
	}
	defer unlockHooksOpen(lock)

	short, err := shortHooksFile(location.Hooks)
	if err != nil {
		return nil, err
	}
	if !short {
		hooks, err := openHookDatabaseOnce(ctx, location, limits, counterOnly, busyTimeout, false)
		if !Damaged(err) {
			return hooks, err
		}
	}
	if _, err = setAsideHooks(ctx, location.Hooks, time.Now()); err != nil {
		return nil, err
	}
	return openHookDatabaseOnce(ctx, location, limits, counterOnly, busyTimeout, false)
}

// SQLite can read less than a page as an empty database and write a page
// when switching to WAL. Preserve these files before opening them in SQLite.
func shortHooksFile(path string) (bool, error) {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return info.Mode().IsRegular() && info.Size() < 512, nil
}

// Inspect only metadata outside SQLite. On POSIX, closing a separate file
// descriptor after reading the header releases the process's SQLite locks,
// including a transaction held by another goroutine.
func openCurrentHooks(ctx context.Context, location Location, limits budget, counterOnly bool, busyTimeout int) (*Hooks, error) {
	info, err := os.Stat(location.Hooks)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 512 {
		return nil, errNotCurrent
	}
	if _, err := os.Lstat(location.Hooks + "-journal"); !errors.Is(err, os.ErrNotExist) {
		return nil, errNotCurrent
	}
	return openHookDatabaseOnce(ctx, location, limits, counterOnly, busyTimeout, true)
}

func probeCurrentHeader(ctx context.Context, path string, limits budget, busyTimeout int) (*sql.DB, error) {
	// Probing in mode=rw can replay a journal by pathname even if the
	// opened inode has since been archived. A replacement database can
	// create that journal after a filesystem check. Use SQLite read-only
	// until the database header confirms the current schema. The actual
	// opener checks WAL mode and version without creating or converting.
	probe, err := openHeaderReader(path)
	if err != nil {
		return nil, err
	}
	var version int
	read := func() error {
		var err error
		version, err = schemaVersion(ctx, probe)
		return err
	}
	if busyTimeout > 1 {
		err = retryHookHeader(ctx, limits.writerBusy, read)
	} else {
		err = read()
	}
	if err == nil && version != SchemaVersion {
		err = errNotCurrent
	}
	if err != nil {
		_ = probe.Close()
		return nil, err
	}
	return probe, nil
}

// errNotCurrent: the store needs creating or migrating, which only an open
// holding the recovery lock does.
var errNotCurrent = errors.New("hooks.db needs migrating")

func openHookDatabaseOnce(ctx context.Context, location Location, limits budget, counterOnly bool, busyTimeout int, currentOnly bool) (*Hooks, error) {
	var probe *sql.DB
	if currentOnly {
		var err error
		probe, err = probeCurrentHeader(ctx, location.Hooks, limits, busyTimeout)
		if err != nil {
			return nil, err
		}
		// Keep WAL state open across the handoff to the writer. A counter
		// writer can retain this reader instead of opening a third connection.
		defer func() {
			if probe != nil {
				_ = probe.Close()
			}
		}()
	}
	db, version, err := openHookFile(ctx, location.Hooks, limits, busyTimeout, !currentOnly)
	if err != nil {
		return nil, err
	}
	if currentOnly && version != SchemaVersion {
		_ = db.Close()
		return nil, errNotCurrent
	}
	var counterReader *sql.DB
	if counterOnly {
		// Keep sidecars across short-lived counter writers.
		// Recreating/deleting them on every hook is costly on Windows. SQLite
		// still checkpoints automatically; journal mode and sync policy do not change.
		conn, err := db.Conn(ctx)
		if err == nil {
			err = conn.Raw(func(driverConn any) error {
				fc, ok := driverConn.(sqlite.FileControl)
				if !ok {
					return fmt.Errorf("SQLite file control is unavailable")
				}
				_, err := fc.FileControlPersistWAL("main", 1)
				return err
			})
			_ = conn.Close()
		}
		if err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	if version > SchemaVersion {
		err = futureSchema("hooks.db", version)
	}
	if err == nil && version < SchemaVersion {
		var steps []migration
		for i, name := range hookMigrationFiles {
			var data []byte
			data, err = schemas.ReadFile("schema/hooks/" + name)
			if err != nil {
				break
			}
			steps = append(steps, migration{i + 1, string(data)})
		}
		if err == nil {
			initialized := false
			if version == 0 {
				initialized, err = initializeEmptyHooks(ctx, db, steps)
			}
			if err == nil && !initialized {
				err = migrate(ctx, db, steps)
			}
		}
	}
	if err == nil && counterOnly && probe != nil {
		counterReader, probe = probe, nil
	} else if err == nil && counterOnly {
		// A separate read-only connection only reads the database header. ATTACH
		// also loads both schemas, work the counter writer does not need.
		// Close this connection last to retain the WAL without a close checkpoint.
		counterReader, err = openHeaderReader(location.Hooks)
		if err == nil {
			var readerVersion int
			readerVersion, err = schemaVersion(ctx, counterReader)
			if err == nil && readerVersion > SchemaVersion {
				err = futureSchema("hooks.db", readerVersion)
			}
		}
	}
	if err != nil {
		_ = db.Close()
		if counterReader != nil {
			_ = counterReader.Close()
		}
		return nil, err
	}
	return &Hooks{directory: location.Directory, db: db, budget: limits, connectionBusyMS: busyTimeout, counterOnly: counterOnly, counterReader: counterReader}, nil
}

// Damaged reports SQLite saying the file is not a database or is malformed.
func Damaged(err error) bool {
	var sqliteErr *sqlite.Error
	if !errors.As(err, &sqliteErr) {
		return false
	}
	switch sqliteErr.Code() & 255 {
	case 11, 26: // SQLITE_CORRUPT, SQLITE_NOTADB
		return true
	}
	return false
}

// Unavailable reports a hooks.db that couldn't be used for this call: busy,
// locked, out of time, damaged or unreadable. It says nothing about the
// knowledge the call would send, which lives in files.
func Unavailable(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) || errors.Is(err, ErrRecoveryBusy) || Damaged(err) {
		return true
	}
	var pathErr *os.PathError
	var renameErr *os.LinkError
	if errors.As(err, &pathErr) || errors.As(err, &renameErr) {
		return true
	}
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		switch sqliteErr.Code() & 255 {
		case 5, 6, 10, 13, 14: // BUSY, LOCKED, IOERR, FULL, CANTOPEN
			return true
		}
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "database is locked") || strings.Contains(text, "sqlite_busy")
}

// ErrRecoveryBusy: another hook is setting the damaged file aside right now.
var ErrRecoveryBusy = errors.New("hooks.db is being replaced by another call")

// DamagedSuffix names a hooks.db that was set aside: hooks.db.corrupt-<UTC time>.
const DamagedSuffix = ".corrupt-"

// SetAsideDamagedHooks keeps an unusable database and its sidecars under a
// timestamped name. An empty name means the database is healthy or missing.
func SetAsideDamagedHooks(ctx context.Context, path string, now time.Time) (string, error) {
	lock, err := lockHooksOpen(ctx, path)
	if err != nil {
		return "", err
	}
	defer unlockHooksOpen(lock)

	if damaged, err := stillDamaged(ctx, path); err != nil || !damaged {
		return "", err
	}
	return setAsideHooks(ctx, path, now)
}

// The caller holds the open lock. Move sidecars first so a new database can
// never replay the damaged one's WAL or rollback journal if recovery stops.
func setAsideHooks(ctx context.Context, path string, now time.Time) (string, error) {
	// A file another process is creating is locked before its first page exists.
	// Renaming it then succeeds on Linux and macOS, and that process's commit
	// lands in the archived copy.
	if err := refuseLiveHooks(ctx, path); err != nil {
		return "", err
	}
	stamp := path + DamagedSuffix + now.UTC().Format("20060102-150405")
	suffixes := [...]string{"-wal", "-shm", "-journal", ""}
	target := stamp
	for i := 2; ; i++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		taken := false
		for _, suffix := range suffixes {
			if _, err := os.Lstat(target + suffix); err == nil {
				taken = true
				break
			} else if !errors.Is(err, os.ErrNotExist) {
				return "", err
			}
		}
		if !taken {
			break
		}
		target = fmt.Sprintf("%s-%d", stamp, i)
	}
	for _, suffix := range suffixes {
		if err := os.Rename(path+suffix, target+suffix); err != nil &&
			(suffix == "" || !errors.Is(err, os.ErrNotExist)) {
			return "", err
		}
	}
	return target, nil
}

// lockedDatabase reports a SQLite busy or locked result. A file in that state
// is open somewhere; it is not damaged.
func lockedDatabase(err error) bool {
	if err == nil {
		return false
	}
	var sqliteErr *sqlite.Error
	if errors.As(err, &sqliteErr) {
		switch sqliteErr.Code() & 255 {
		case 5, 6: // SQLITE_BUSY, SQLITE_LOCKED
			return true
		}
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "database is locked") || strings.Contains(text, "sqlite_busy")
}

// refuseLiveHooks returns an error when path is a database another process
// holds. A short file is not enough to decide: SQLite creates hooks.db and
// takes its lock before writing a page, so a live database can be zero bytes.
// The probe is closed before return. Holding it open would make the rename
// fail on Windows even after the file is known to be unused.
func refuseLiveHooks(ctx context.Context, path string) error {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	// Opening a zero-byte file makes SQLite delete a leftover -wal. Keep the
	// bytes and put them back: recovery has to archive the file it found.
	var sidecars map[string][]byte
	if info.Size() == 0 {
		sidecars, err = readHookSidecars(path)
		if err != nil {
			return err
		}
	}
	probeErr := probeLiveHooks(ctx, path)
	if info.Size() == 0 {
		if err := restoreHookSidecars(path, sidecars); err != nil {
			return err
		}
	}
	return probeErr
}

func probeLiveHooks(ctx context.Context, path string) error {
	db, err := openDatabaseWithBusyTimeout(path, true, 0)
	if err != nil {
		if lockedDatabase(err) {
			return err
		}
		return nil
	}
	defer db.Close()
	var one int
	err = db.QueryRowContext(ctx, "SELECT 1").Scan(&one)
	if err == nil {
		return nil
	}
	if lockedDatabase(err) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}

func readHookSidecars(path string) (map[string][]byte, error) {
	saved := map[string][]byte{}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		data, err := os.ReadFile(path + suffix)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		saved[suffix] = data
	}
	return saved, nil
}

func restoreHookSidecars(path string, saved map[string][]byte) error {
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		target := path + suffix
		data, ok := saved[suffix]
		got, err := os.ReadFile(target)
		exists := err == nil
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if !ok {
			if exists {
				if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
			continue
		}
		if exists && bytes.Equal(got, data) {
			continue
		}
		if err := os.WriteFile(target, data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func stillDamaged(ctx context.Context, path string) (bool, error) {
	if short, err := shortHooksFile(path); short || err != nil {
		return short, err
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	db, err := openDatabaseWithBusyTimeout(path, true, ReaderBusyTimeoutMS)
	if err != nil {
		return false, err
	}
	defer db.Close()
	var tables int
	err = db.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_schema").Scan(&tables)
	if Damaged(err) {
		return true, nil
	}
	return false, err
}

func (hooks *Hooks) Close() error {
	err := hooks.db.Close()
	if hooks.counterReader != nil {
		err = errors.Join(err, hooks.counterReader.Close())
	}
	return err
}

func (hooks *Hooks) busyTimeout() int {
	return hooks.connectionBusyMS
}

type Session struct {
	SessionID  string `json:"session_id"`
	Agent      string `json:"agent"`
	ProjectID  string `json:"project_id"`
	Checkout   string `json:"checkout"`
	StartedAt  string `json:"started_at"`
	LastSeenAt string `json:"last_seen_at"`
	Paused     bool   `json:"paused"`
}

func (hooks *Hooks) PutSession(session Session) error {
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.writer)
	defer cancel()
	return hooks.write(ctx, `INSERT INTO sessions(session_id,agent,project_id,checkout,started_at,last_seen_at,paused)
 VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,paused=excluded.paused`,
		session.SessionID, session.Agent, session.ProjectID, session.Checkout, session.StartedAt, session.LastSeenAt, session.Paused)
}

// Short SQLite waits reset its exponential backoff so a stream of other writers
// cannot repeatedly miss each newly released lock. The total wait budget stays
// WriterBusyTimeoutMS; it does not restart with each attempt.
func (hooks *Hooks) write(ctx context.Context, statement string, args ...any) error {
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	return hooks.retryStatement(ctx, conn, statement, args...)
}

func (hooks *Hooks) retryStatement(ctx context.Context, conn *sql.Conn, statement string, args ...any) error {
	err := retryConn(ctx, conn, hooks.budget.writerBusy, hooks.busyTimeout(), func() error {
		_, err := conn.ExecContext(ctx, statement, args...)
		return err
	})
	// The driver may report cancellation after SQLite acquired the writer.
	// The caller's normal rollback defer only runs after a successful BEGIN.
	if statement == "BEGIN IMMEDIATE" && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
		_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
	}
	return err
}

// retryConn runs one statement in short busy waits. SQLite's own handler
// backs off to 50–100ms sleeps, so hooks that start together miss a lock
// that frees in between. The total wait stays `busy`; it does not restart.
func retryConn(ctx context.Context, conn *sql.Conn, busy time.Duration, restoreMS int, run func() error) error {
	var err error
	until := time.Now().Add(busy)
	if deadline, ok := ctx.Deadline(); ok && deadline.Add(-25*time.Millisecond).Before(until) {
		until = deadline.Add(-25 * time.Millisecond)
	}
	defer func() {
		_, _ = conn.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout=%d", restoreMS))
	}()
	for {
		remaining := time.Until(until).Milliseconds()
		if remaining <= 0 {
			if err != nil {
				return err
			}
			return context.DeadlineExceeded
		}
		wait := int64(25)
		if remaining < wait {
			wait = remaining
		}
		if _, err = conn.ExecContext(ctx, fmt.Sprintf("PRAGMA busy_timeout=%d", wait)); err != nil {
			return err
		}
		err = run()
		if err == nil {
			return nil
		}
		var sqliteErr *sqlite.Error
		if !errors.As(err, &sqliteErr) || sqliteErr.Code()&255 != 5 {
			return err
		}
		if time.Until(until) <= time.Millisecond {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Millisecond):
		}
	}
}

// openHookFile opens hooks.db and reads the header. Short busy waits restart
// SQLite's backoff without opening and configuring a fresh connection on
// each attempt. Restore the caller's busy timeout before returning it.
//
// Only an open holding the recovery lock may create the file or change its
// journal mode. Without the lock, the file seen a moment ago may have just
// been set aside, and its replacement may still be half made: writing to
// either races the recovery.
func openHookFile(ctx context.Context, path string, limits budget, busyTimeout int, create bool) (*sql.DB, int, error) {
	const headerSliceMS = 25
	mode := "rw"
	if create {
		mode = "rwc"
	}
	db, err := openDatabaseMode(path, mode, min(busyTimeout, headerSliceMS))
	if err != nil {
		return nil, 0, err
	}
	var version int
	read := func() error {
		var err error
		version, err = readHookHeader(ctx, db, create)
		return err
	}
	if busyTimeout <= headerSliceMS {
		err = read()
	} else {
		err = retryHookHeader(ctx, limits.writerBusy, read)
		if err == nil {
			_, err = db.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout=%d", busyTimeout))
		}
	}
	if err != nil {
		_ = db.Close()
		return nil, 0, err
	}
	return db, version, nil
}

func retryHookHeader(ctx context.Context, wait time.Duration, read func() error) error {
	until := time.Now().Add(wait)
	if deadline, ok := ctx.Deadline(); ok && deadline.Add(-25*time.Millisecond).Before(until) {
		until = deadline.Add(-25 * time.Millisecond)
	}
	for {
		err := read()
		if !lockedDatabase(err) || time.Until(until) <= time.Millisecond {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(time.Millisecond):
		}
		if !time.Now().Before(until) {
			return err
		}
	}
}

func readHookHeader(ctx context.Context, db *sql.DB, setWAL bool) (int, error) {
	version, err := schemaVersion(ctx, db)
	if err != nil {
		return 0, err
	}
	var mode string
	if err = db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil {
		return 0, err
	}
	if mode != "wal" {
		if !setWAL {
			return 0, errNotCurrent
		}
		if _, err = db.ExecContext(ctx, "PRAGMA journal_mode=WAL"); err != nil {
			return 0, err
		}
	}
	return version, nil
}

func (hooks *Hooks) Session(id string) (*Session, error) {
	ctx, cancel := context.WithTimeout(context.Background(), hooks.budget.reader)
	defer cancel()
	conn, err := hooks.db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA busy_timeout=%d", ReaderBusyTimeoutMS)); err != nil {
		return nil, err
	}
	defer func() {
		_, _ = conn.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout=%d", hooks.busyTimeout()))
	}()
	var session Session
	err = conn.QueryRowContext(ctx, "SELECT session_id,agent,project_id,checkout,started_at,last_seen_at,paused FROM sessions WHERE session_id=?", id).
		Scan(&session.SessionID, &session.Agent, &session.ProjectID, &session.Checkout, &session.StartedAt, &session.LastSeenAt, &session.Paused)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &session, nil
}

type Reader struct {
	db      *sql.DB
	Version int
	budget  budget
	unlock  func()
}
type Project struct {
	ID, RootPath, Kind, CreatedAt string
	Shared                        bool
}

// Missing/busy/incompatible files return errors quickly; callers ignore them and allow the call.
func OpenRecord(location Location) (*Reader, error) { return openRecord(location, hookBudget) }

// evaluationReader is the read budget of a check someone asked for: long
// enough to open and read the record on a loaded machine.
// Keep src/record/restore.ts's lockless reader grace period longer than this.
const evaluationReader = 2 * time.Second

// OpenEvaluationRecord opens the record for an explicit check. Live hooks use
// OpenRecord, whose budget keeps an agent's tool call fast.
func OpenEvaluationRecord(location Location) (*Reader, error) {
	return openRecord(location, budget{reader: evaluationReader})
}

func openRecord(location Location, limits budget) (*Reader, error) {
	ctx, cancel := context.WithTimeout(context.Background(), limits.reader)
	defer cancel()
	unlock, err := lockRecordRead(ctx, location.Record)
	if err != nil {
		return nil, err
	}
	if err := refuseTruncatedRecordWithSidecars(location.Record); err != nil {
		unlock()
		return nil, err
	}
	db, err := openDatabase(location.Record, true)
	if err != nil {
		unlock()
		return nil, err
	}
	version, err := schemaVersion(ctx, db)
	if err == nil && version > RecordSchemaVersion {
		err = futureSchema("record.db", version, RecordSchemaVersion)
	}
	if err != nil {
		_ = db.Close()
		unlock()
		return nil, err
	}
	return &Reader{db, version, limits, unlock}, nil
}

func (reader *Reader) Close() error {
	err := reader.db.Close()
	reader.unlock()
	return err
}

// CheckoutProjectID is the hook path: native path normalization and one indexed
// read, never Git. Only an unregistered checkout may need ResolveProject.
func (reader *Reader) CheckoutProjectID(checkout string) (string, bool, error) {
	_, id, found, err := reader.CheckoutRoot(checkout)
	return id, found, err
}

// CheckoutRoot is CheckoutProjectID plus the registered checkout folder that
// matched (normalized as Node stores it), for a path anywhere inside it.
func (reader *Reader) CheckoutRoot(checkout string) (string, string, bool, error) {
	path, err := realPath(checkout)
	if err != nil {
		return "", "", false, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	requested := path
	query := "SELECT project_id,provisional FROM checkouts WHERE path=?"
	if reader.Version == 0 {
		query = "SELECT project_id,NULL FROM checkouts WHERE path=?"
	}
	for {
		var id string
		var provisional sql.NullString
		err = reader.db.QueryRowContext(ctx, query, path).Scan(&id, &provisional)
		if err != nil && err != sql.ErrNoRows {
			return "", "", false, err
		}
		_, markerErr := os.Stat(filepath.Join(path, ".git"))
		if err == nil && (path == requested || strings.HasPrefix(id, "g-") || provisional.Valid || markerErr == nil) {
			return path, id, true, nil
		}
		if markerErr == nil {
			return "", "", false, nil
		}
		parent := filepath.Dir(path)
		if parent == path {
			return "", "", false, nil
		}
		path = parent
	}
}
func (reader *Reader) Project(id string) (*Project, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var project Project
	err := reader.db.QueryRowContext(ctx, "SELECT id,root_path,kind,shared,created_at FROM projects WHERE id=?", id).
		Scan(&project.ID, &project.RootPath, &project.Kind, &project.Shared, &project.CreatedAt)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &project, nil
}
func (reader *Reader) Setting(scope, key string) (string, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var value string
	err := reader.db.QueryRowContext(ctx, "SELECT value FROM settings WHERE scope=? AND key=?", scope, key).Scan(&value)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	return value, err == nil, err
}

// BoundedSetting never materializes an oversized derived snapshot.
func (reader *Reader) BoundedSetting(scope, key string, limit int) (string, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var value string
	err := reader.db.QueryRowContext(ctx, "SELECT value FROM settings WHERE scope=? AND key=? AND length(CAST(value AS BLOB))<=?", scope, key, limit).Scan(&value)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	return value, err == nil, err
}

// HasSetting reads a bounded presence bit without materializing an arbitrary
// settings value. Personal-note tombstones use it on the delivery boundary.
func (reader *Reader) HasSetting(scope, key string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var found int
	err := reader.db.QueryRowContext(ctx, "SELECT 1 FROM settings WHERE scope=? AND key=?", scope, key).Scan(&found)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

// LearnedBlocked reads a learned rule's three holds from one snapshot. A
// refusal applies to every copy, a personal retirement to local copies, and
// a report only to the revision in the checkout where it was made.
func (reader *Reader) LearnedBlocked(project, checkout, entry, hash string, local bool) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var blocked bool
	err := reader.db.QueryRowContext(ctx, `SELECT
 EXISTS(SELECT 1 FROM settings WHERE scope=? AND key=?) OR
 (? AND EXISTS(SELECT 1 FROM settings WHERE scope=? AND key=?)) OR
 (? AND EXISTS(SELECT 1 FROM settings WHERE scope=? AND key=?
    AND json_extract(CASE WHEN json_valid(value) THEN value END,'$.entryHash')=?))`,
		project, "learning.deep.refused."+entry, local, project, "knowledge.retired."+entry,
		hash != "", project, "learning.report."+entry+"."+place.ShortHash(checkout), hash).Scan(&blocked)
	return blocked, err
}

// RuleReportPending binds a local hold to one checkout and exact rule.
func (reader *Reader) RuleReportPending(project, checkout, entry, hash string) (bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), reader.budget.reader)
	defer cancel()
	var pending bool
	err := reader.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM settings
 WHERE scope=? AND key=? AND json_extract(CASE WHEN json_valid(value) THEN value END,'$.entryHash')=?)`,
		project, "learning.report."+entry+"."+place.ShortHash(checkout), hash).Scan(&pending)
	return pending, err
}
