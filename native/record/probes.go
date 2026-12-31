package record

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
)

func ruleEditKey(key string) bool {
	if len(key) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil
}

// Probes contain receipt identities and closed kinds only. They never retain
// the code, command or prompt that produced an observation.
func observeProbes(ctx context.Context, c *sql.Conn, req DeliveryRequest, epoch int, stamp string) error {
	observed := map[string]AdviceObservation{}
	for _, o := range req.Probes {
		if (o.Kind == "followed" || o.Kind == "missed") && ruleEditKey(o.Detail) {
			// An edit can answer a receipt from before compaction. The journal
			// joins the key to the same session and path during upkeep.
			_, err := c.ExecContext(ctx, `INSERT INTO followups(delivery_id,ts,kind,detail)
 SELECT d.id,?,?,? FROM deliveries d
 WHERE d.id=? AND d.entry_id=? AND d.session_id=? AND d.agent_id=? AND d.project_id=? AND d.checkout=?
 AND d.action='given' AND NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind=? AND f.detail=?)`,
				stamp, o.Kind, o.Detail, o.ReceiptID, o.EntryID, req.Session.SessionID, req.AgentID, req.Session.ProjectID, req.Session.Checkout, o.Kind, o.Detail)
			if err != nil {
				return err
			}
			continue
		}
		if o.Kind == "edit" || o.Kind == "command" {
			if !validEffect(o.Detail) || o.EntryID == "" || o.ReceiptID == "" || len(o.EntryID) > 128 || len(o.ReceiptID) > 128 {
				return errors.New("invalid advice effect")
			}
			observation, found := observed[o.EntryID]
			if !found {
				observation = AdviceObservation{Branch: req.Branch, Head: req.Head}
				err := c.QueryRowContext(ctx, "SELECT verdict,inputs_hash FROM verdicts WHERE project_id=? AND checkout=? AND entry_id=?", req.Session.ProjectID, req.Session.Checkout, o.EntryID).Scan(&observation.Verdict, &observation.InputsHash)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				observed[o.EntryID] = observation
			}
			var effect AdviceEffect
			_ = json.Unmarshal([]byte(o.Detail), &effect)
			proof, _ := json.Marshal(observation)
			digest := sha256.Sum256([]byte(effect.Key + "\n" + string(proof)))
			effect.Key = hex.EncodeToString(digest[:])
			effect.Observed = &observation
			data, _ := json.Marshal(effect)
			detail := string(data)
			if !validEffect(detail) {
				return errors.New("invalid advice observation")
			}
			_, err := c.ExecContext(ctx, `INSERT INTO followups(delivery_id,ts,kind,detail)
 SELECT d.id,?,?,? FROM deliveries d WHERE d.id=? AND d.entry_id=?
 AND d.session_id=? AND d.agent_id=? AND d.epoch=? AND d.project_id=? AND d.checkout=?
 AND d.action IN ('given','replaced') AND d.moment<>'correction'
 AND NOT EXISTS(SELECT 1 FROM deliveries x WHERE x.session_id=d.session_id AND x.agent_id=d.agent_id AND x.epoch=d.epoch AND x.entry_id=d.entry_id AND x.moment='correction')
 AND (SELECT count(*) FROM followups f WHERE f.delivery_id=d.id AND f.kind IN ('edit','command'))<64
 AND NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind=? AND f.detail=?)`, stamp, o.Kind, detail, o.ReceiptID, o.EntryID, req.Session.SessionID, req.AgentID, epoch, req.Session.ProjectID, req.Session.Checkout, o.Kind, detail)
			if err != nil {
				return err
			}
			continue
		}
		switch o.Kind {
		case "followed", "missed", "opened", "wrong":
		default:
			return errors.New("invalid probe kind")
		}
		if o.EntryID == "" || o.ReceiptID == "" || len(o.EntryID) > 128 || len(o.ReceiptID) > 128 || strings.ContainsRune(o.EntryID+o.ReceiptID, 0) {
			return errors.New("invalid probe identity")
		}
		result, err := c.ExecContext(ctx, `INSERT INTO followups(delivery_id,ts,kind)
 SELECT d.id,?,? FROM deliveries d WHERE d.id=? AND d.entry_id=?
 AND d.session_id=? AND d.agent_id=? AND d.epoch=? AND d.project_id=? AND d.checkout=?
 AND d.action IN ('given','replaced') AND d.moment<>'correction'
 AND NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind=?)`, stamp, o.Kind, o.ReceiptID, o.EntryID, req.Session.SessionID, req.AgentID, epoch, req.Session.ProjectID, req.Session.Checkout, o.Kind)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n > 0 {
			if err = probeCounter(ctx, c, stamp[:10], req.Session.Agent, o.Kind, 1); err != nil {
				return err
			}
		}
	}
	for _, id := range req.Touches {
		if len(id) > 128 || strings.ContainsRune(id, 0) {
			return errors.New("invalid touch identity")
		}
		if _, err := c.ExecContext(ctx, `INSERT OR IGNORE INTO delivery_touches SELECT id FROM deliveries WHERE id=? AND session_id=? AND agent_id=? AND epoch=? AND project_id=? AND checkout=? AND action IN ('given','replaced') AND moment<>'correction'`, id, req.Session.SessionID, req.AgentID, epoch, req.Session.ProjectID, req.Session.Checkout); err != nil {
			return err
		}
	}
	return nil
}

func probeCounter(ctx context.Context, c *sql.Conn, day, agent, kind string, count int) error {
	if count == 0 || !telemetryAgent(agent) {
		return nil
	}
	_, err := c.ExecContext(ctx, `INSERT INTO counters_go(day,name,value) VALUES(?,?,?) ON CONFLICT(day,name) DO UPDATE SET value=min(2147483647,value+excluded.value)`, day, "agent:"+agent+":knowledge."+kind, count)
	return err
}

type ProbeRow struct {
	ID, EntryID, RulePath, EntryHash string
	Current                          bool
}

// ProbeEntries is bounded and called only after a delivery/lifecycle call has
// already opened storage. A tool miss never opens SQLite to look for probes.
// Reads stay on the current epoch. An edit also reads earlier receipts that
// name a file, so a later edit can answer one from before compaction. That
// older scan is skipped when the session has one epoch: the indexed current
// epoch query already has every receipt, and the or-across-epochs plan was
// the slow part of an ordinary edit.
func (h *Hooks) ProbeEntries(session, agent, project, checkout string, ruleEdits ...bool) ([]ProbeRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	edits := len(ruleEdits) > 0 && ruleEdits[0]
	var maxEpoch, minEpoch sql.NullInt64
	err := h.db.QueryRowContext(ctx, `SELECT max(epoch), min(epoch) FROM epochs WHERE session_id=? AND agent_id=?`, session, agent).Scan(&maxEpoch, &minEpoch)
	if err != nil {
		return nil, err
	}
	if !maxEpoch.Valid {
		return nil, nil
	}
	query := `SELECT id,entry_id,'','',1 FROM deliveries WHERE session_id=? AND agent_id=? AND epoch=? AND project_id=? AND checkout=? AND action IN ('given','replaced') AND moment<>'correction' ORDER BY rowid DESC LIMIT 1000`
	if edits {
		query = `SELECT id,entry_id,
 coalesce(json_extract(CASE WHEN action='given' AND json_valid(detail) THEN detail END,'$.rule_path'),''),
 coalesce(json_extract(CASE WHEN action='given' AND json_valid(detail) THEN detail END,'$.entry_hash'),''),
 1
 FROM deliveries WHERE session_id=? AND agent_id=? AND epoch=? AND project_id=? AND checkout=? AND action IN ('given','replaced') AND moment<>'correction' ORDER BY rowid DESC LIMIT 1000`
	}
	rows, err := h.db.QueryContext(ctx, query, session, agent, maxEpoch.Int64, project, checkout)
	if err != nil {
		return nil, err
	}
	out, err := scanProbeRows(rows)
	if err != nil || !edits || !minEpoch.Valid || minEpoch.Int64 >= maxEpoch.Int64 || len(out) >= 1000 {
		return out, err
	}
	rows, err = h.db.QueryContext(ctx, `SELECT id,entry_id,
 coalesce(json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.rule_path'),''),
 coalesce(json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.entry_hash'),''),
 0
 FROM deliveries WHERE session_id=? AND agent_id=? AND epoch<? AND project_id=? AND checkout=?
 AND action='given' AND moment<>'correction'
 AND coalesce(json_extract(CASE WHEN json_valid(detail) THEN detail END,'$.rule_path'),'')<>''
 ORDER BY rowid DESC LIMIT ?`, session, agent, maxEpoch.Int64, project, checkout, 1000-len(out))
	if err != nil {
		return nil, err
	}
	older, err := scanProbeRows(rows)
	return append(out, older...), err
}

func scanProbeRows(rows *sql.Rows) ([]ProbeRow, error) {
	var out []ProbeRow
	var err error
	for rows.Next() {
		var r ProbeRow
		var current sql.NullInt64
		if err = rows.Scan(&r.ID, &r.EntryID, &r.RulePath, &r.EntryHash, &current); err != nil {
			break
		}
		r.Current = current.Valid && current.Int64 != 0
		out = append(out, r)
	}
	return out, errors.Join(err, rows.Err(), rows.Close())
}

// UnscoredHandIn is a hand-in stop whose next command has not been scored.
// The claim was delivered; a later commit says whether the obligation was met.
func (h *Hooks) UnscoredHandIn(session, agent, project, checkout string) ([]ProbeRow, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	rows, err := h.db.QueryContext(ctx, `SELECT d.id, d.entry_id,
 coalesce(json_extract(CASE WHEN json_valid(d.detail) THEN d.detail END,'$.rule_path'),''),
 coalesce(json_extract(CASE WHEN json_valid(d.detail) THEN d.detail END,'$.entry_hash'),''),
 1
 FROM deliveries d
 WHERE d.session_id=? AND d.agent_id=? AND d.project_id=? AND d.checkout=?
 AND d.moment='hand-in' AND d.action='given'
 AND d.epoch=(SELECT max(epoch) FROM epochs WHERE session_id=? AND agent_id=?)
 AND NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind IN ('followed','missed'))
 ORDER BY d.rowid LIMIT 64`, session, agent, project, checkout, session, agent)
	if err != nil {
		return nil, err
	}
	return scanProbeRows(rows)
}

func (h *Hooks) Intent(session, agent string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.budget.reader)
	defer cancel()
	var intent string
	err := h.db.QueryRowContext(ctx, `SELECT intent FROM epochs WHERE session_id=? AND agent_id=? ORDER BY epoch DESC LIMIT 1`, session, agent).Scan(&intent)
	if errors.Is(err, sql.ErrNoRows) {
		return "investigating", nil
	}
	return intent, err
}
