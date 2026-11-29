//go:build unix

// The activity-file technique follows the cancellation test in
// github.com/kagent-dev/kagent/go/harness/claude/internal/driver (Apache-2.0, v1.0.1).

package osutil

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestTerminateProcessGroupStopsDescendants(t *testing.T) {
	// Nothing here ignores SIGTERM, so one signal ends the whole group.
	script := `#!/bin/sh
sh -c 'while :; do printf x >> "$ACTIVITY_PATH"; sleep 0.02; done' &
sleep 60
`
	process, activityPath := startActivityScript(t, script)
	assertActivityStops(t, activityPath, process, TerminateProcessGroup)
}

func TestKillProcessGroupStopsDescendantsThatIgnoreSIGTERM(t *testing.T) {
	// The script and its background loop both ignore SIGTERM, so only
	// SIGKILL ends them.
	script := `#!/bin/sh
trap '' TERM
sh -c 'trap "" TERM; while :; do printf x >> "$ACTIVITY_PATH"; sleep 0.02; done' &
sleep 60
`
	process, activityPath := startActivityScript(t, script)
	assertActivityContinues(t, activityPath, process, TerminateProcessGroup)
	assertActivityStops(t, activityPath, process, KillProcessGroup)
}

// startActivityScript runs script as the leader of its own process group and
// returns once the descendant it spawns has begun appending to the activity
// file, so the group is observable before it is signaled.
func startActivityScript(t *testing.T, script string) (*os.Process, string) {
	t.Helper()
	dir := t.TempDir()
	activityPath := filepath.Join(dir, "activity")
	scriptPath := filepath.Join(dir, "script")
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(scriptPath)
	command.Env = append(os.Environ(), "ACTIVITY_PATH="+activityPath)
	ConfigureProcessGroup(command)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = KillProcessGroup(command.Process)
		_ = command.Wait()
	})
	waitForActivity(t, activityPath)
	return command.Process, activityPath
}

// assertActivityStops delivers signal to the process group and fails unless
// the descendant's writes stop within a few seconds.
func assertActivityStops(t *testing.T, activityPath string, process *os.Process, signal func(*os.Process) error) {
	t.Helper()
	if err := signal(process); err != nil {
		t.Fatalf("signal process group: %v", err)
	}
	// The descendant writes every 20 ms; 200 ms without growth means it is gone.
	deadline := time.Now().Add(5 * time.Second)
	last, grew := activitySize(t, activityPath), time.Now()
	for time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		if size := activitySize(t, activityPath); size != last {
			last, grew = size, time.Now()
			continue
		}
		if time.Since(grew) >= 200*time.Millisecond {
			return
		}
	}
	t.Fatalf("descendant still running after signal: activity file grew to %d bytes and never stopped", last)
}

// assertActivityContinues delivers signal to the process group and fails
// unless the descendant keeps appending to the activity file, which shows
// the signal was ignored.
func assertActivityContinues(t *testing.T, activityPath string, process *os.Process, signal func(*os.Process) error) {
	t.Helper()
	before := activitySize(t, activityPath)
	if err := signal(process); err != nil {
		t.Fatalf("signal process group: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		if activitySize(t, activityPath) > before {
			return
		}
	}
	t.Fatalf("descendant stopped after a signal it should have ignored: activity file stayed at %d bytes", before)
}

func waitForActivity(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		info, err := os.Stat(path)
		if err == nil {
			if info.Size() > 0 {
				return
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("stat activity file: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for descendant activity")
}

func activitySize(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat activity file: %v", err)
	}
	return info.Size()
}
