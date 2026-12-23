package delivery

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/filelock"
)

// handInDecided is nil except in tests. It runs after a hand-in has chosen what
// to show and before it claims that in the state file, the moment two hook
// processes could both have decided the same thing.
var handInDecided func()

// handInClaim is what this hook process may show: the rules it was first to
// show, and the ones it was first to stop a command with.
type handInClaim struct {
	context []string
	denied  []string
}

// claimHandIn records what this process decided to show, under the state
// file's lock, and returns only the part nobody else got to first. A rule
// another process already showed this epoch is dropped. A command is stopped
// by one process: when another already stopped it, this one lets it through,
// and the rules it would have stopped with stay due and are shown as context
// at the next hand-in or at Stop.
func (s *bumpState) claimHandIn(file string, shown, stopping []string) (handInClaim, error) {
	if s == nil {
		return handInClaim{}, errors.New("no speed bump state")
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return handInClaim{}, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
	defer cancel()
	lock, err := filelock.Lock(ctx, file)
	if err != nil {
		return handInClaim{}, err
	}
	defer filelock.Unlock(lock)
	disk, err := readBumpFile(file)
	if err != nil {
		return handInClaim{}, err
	}
	var already map[string]bool
	stopTaken := false
	merged := s
	if disk != nil {
		if disk.Epoch > s.Epoch {
			return handInClaim{}, errors.New("speed bump epoch moved")
		}
		if disk.Epoch == s.Epoch {
			already, stopTaken = disk.HandIn, disk.HandInDenied
		}
	}
	var got handInClaim
	for _, id := range shown {
		if !already[id] {
			got.context = append(got.context, id)
		}
	}
	if !stopTaken {
		for _, id := range stopping {
			if !already[id] {
				got.denied = append(got.denied, id)
			}
		}
	}
	// Mark only what is delivered. A rule that lost its stop stays due.
	ours := *s
	ours.HandIn = map[string]bool{}
	for id, on := range s.HandIn {
		if on && !(slices.Contains(stopping, id) && !slices.Contains(got.denied, id)) {
			ours.HandIn[id] = true
		}
	}
	ours.HandInDenied = s.HandInDenied || len(got.denied) > 0
	merged = &ours
	if disk != nil && disk.Epoch == s.Epoch {
		merged = mergeBump(disk, &ours)
	}
	return got, writeBumpFile(file, merged)
}

// keepClaimed returns the blocks whose rule is in claimed, in order.
func keepClaimed(blocks, ids, claimed []string) []string {
	var out []string
	for i, block := range blocks {
		if i < len(ids) && slices.Contains(claimed, ids[i]) {
			out = append(out, block)
		}
	}
	return out
}

func claimedItems(items []*entries.Item, claimed []string) []*entries.Item {
	var out []*entries.Item
	for _, it := range items {
		if slices.Contains(claimed, it.Entry.ID) {
			out = append(out, it)
		}
	}
	return out
}
