package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestParse(t *testing.T) {
	tests := []struct {
		name string
		srcs []string
		want WorkspaceConfig
		err  string
	}{
		{
			name: "unset empty and whitespace yield the empty config",
			srcs: []string{"", "   ", " \n\t "},
			want: WorkspaceConfig{},
		},
		{
			name: "url alone",
			srcs: []string{`{"url":"https://example.com/repo"}`},
			want: WorkspaceConfig{URL: "https://example.com/repo"},
		},
		{
			name: "url with ref",
			srcs: []string{`{"url":"https://example.com/repo","ref":"main"}`},
			want: WorkspaceConfig{URL: "https://example.com/repo", Ref: "main"},
		},
		{
			name: "url with install npm",
			srcs: []string{`{"url":"https://example.com/repo","install":"npm"}`},
			want: WorkspaceConfig{URL: "https://example.com/repo", Install: "npm"},
		},
		{
			name: "ref without url fails",
			srcs: []string{`{"ref":"main"}`, `{"install":"npm"}`},
			err:  "url",
		},
		{
			name: "install other than npm fails",
			srcs: []string{`{"url":"https://example.com/repo","install":"pip"}`},
			err:  "pip",
		},
		{
			name: "unknown key fails",
			srcs: []string{`{"url":"https://example.com/repo","branch":"main"}`},
			err:  "unknown field",
		},
		{
			name: "text that is not JSON fails",
			srcs: []string{"https://example.com/repo"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for _, src := range tt.srcs {
				got, err := Parse(src)
				if tt.err != "" || tt.name == "text that is not JSON fails" {
					if err == nil {
						t.Errorf("Parse(%q) = %v, want an error", src, got)
						continue
					}
					if tt.err != "" && !strings.Contains(err.Error(), tt.err) {
						t.Errorf("Parse(%q) error = %v, want one naming %q", src, err, tt.err)
					}
					continue
				}
				if err != nil {
					t.Errorf("Parse(%q) error = %v, want nil", src, err)
					continue
				}
				if got != tt.want {
					t.Errorf("Parse(%q) = %v, want %v", src, got, tt.want)
				}
			}
		})
	}
}

// runCall is one command the recorded run saw.
type runCall struct {
	dir  string
	argv []string
	env  []string
}

// recordedRun records every command Run received and, on a clone,
// materializes the files a real clone would check out, so the install
// leg sees a lockfile.
type recordedRun struct {
	calls []runCall
	// onClone runs after a "git" argv is recorded, with the clone's argv.
	onClone func(argv []string)
	err     error
}

func (r *recordedRun) run(ctx context.Context, dir string, argv, env []string) error {
	r.calls = append(r.calls, runCall{dir: dir, argv: slices.Clone(argv), env: slices.Clone(env)})
	if r.err != nil {
		return r.err
	}
	if r.onClone != nil && len(argv) > 0 && argv[0] == "git" {
		r.onClone(argv)
	}
	return nil
}

func (r *recordedRun) clones() []runCall {
	var calls []runCall
	for _, call := range r.calls {
		if len(call.argv) > 0 && call.argv[0] == "git" {
			calls = append(calls, call)
		}
	}
	return calls
}

func (r *recordedRun) installs() []runCall {
	var calls []runCall
	for _, call := range r.calls {
		if len(call.argv) > 0 && call.argv[0] == "npm" {
			calls = append(calls, call)
		}
	}
	return calls
}

// envValue returns the value of key in env, or "" when absent.
func envValue(env []string, key string) string {
	for _, entry := range env {
		if value, ok := strings.CutPrefix(entry, key+"="); ok {
			return value
		}
	}
	return ""
}

func jsonLogger(logs *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func TestEnsureClonesIntoAnEmptyDirectory(t *testing.T) {
	tests := []struct {
		name     string
		ref      string
		wantArgv []string
	}{
		{
			name:     "no ref",
			wantArgv: []string{"git", "clone", "--", "https://example.com/repo"},
		},
		{
			name:     "with ref",
			ref:      "main",
			wantArgv: []string{"git", "clone", "--branch", "main", "--", "https://example.com/repo"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := t.TempDir()
			run := &recordedRun{}
			result, err := Ensure(t.Context(), WorkspaceConfig{URL: "https://example.com/repo", Ref: tt.ref}, Options{
				Dir: dir, Env: []string{"PATH=/usr/bin"}, Run: run.run,
			})
			if err != nil {
				t.Fatal(err)
			}
			if !result.Cloned || result.Installed {
				t.Errorf("Ensure() = %+v, want {Cloned:true Installed:false}", result)
			}
			if len(run.calls) != 1 {
				t.Fatalf("run calls = %d (%v), want 1", len(run.calls), run.calls)
			}
			call := run.calls[0]
			want := append(slices.Clone(tt.wantArgv), dir)
			if !slices.Equal(call.argv, want) {
				t.Errorf("argv = %v, want %v", call.argv, want)
			}
			if want, got := filepath.Dir(dir), call.dir; want != got {
				t.Errorf("cwd = %q, want %q", got, want)
			}
			if got := envValue(call.env, "GIT_TERMINAL_PROMPT"); got != "0" {
				t.Errorf("GIT_TERMINAL_PROMPT = %q, want 0", got)
			}
			if !slices.Contains(call.env, "PATH=/usr/bin") {
				t.Errorf("env %v lost the caller's PATH", call.env)
			}
		})
	}
}

func TestEnsureLeavesAnExistingRepositoryAlone(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	run := &recordedRun{}
	result, err := Ensure(t.Context(), WorkspaceConfig{URL: "https://example.com/repo", Install: "npm"}, Options{
		Dir: dir, Home: t.TempDir(), Run: run.run,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result != (Result{}) {
		t.Errorf("Ensure() = %+v, want the zero result", result)
	}
	if len(run.calls) != 0 {
		t.Errorf("run calls = %v, want none", run.calls)
	}
}

func TestEnsureRefusesADirtyDirectory(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("scratch"), 0o600); err != nil {
		t.Fatal(err)
	}
	run := &recordedRun{}
	_, err := Ensure(t.Context(), WorkspaceConfig{URL: "https://example.com/repo"}, Options{
		Dir: dir, Run: run.run,
	})
	if err == nil || !strings.Contains(err.Error(), dir) {
		t.Errorf("Ensure() error = %v, want one naming %q", err, dir)
	}
	if len(run.calls) != 0 {
		t.Errorf("run calls = %v, want none", run.calls)
	}
}

func TestEnsureInstallsWhenTheLockfileChanges(t *testing.T) {
	home := t.TempDir()
	lockA := []byte(`{"lockfileVersion":3,"name":"first"}`)
	lockB := []byte(`{"lockfileVersion":3,"name":"second"}`)
	digestA := sha256.Sum256(lockA)
	digestB := sha256.Sum256(lockB)

	// materialize is the files a real clone would check out, into the
	// clone target (the last argv element).
	materialize := func(lock []byte) func([]string) {
		return func(argv []string) {
			dir := argv[len(argv)-1]
			if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
				t.Fatal(err)
			}
			if lock == nil {
				return
			}
			if err := os.WriteFile(filepath.Join(dir, "package-lock.json"), lock, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	cfg := WorkspaceConfig{URL: "https://example.com/repo", Install: "npm"}
	marker := filepath.Join(home, "workspace", "install")
	options := func(dir string, run *recordedRun, logs *bytes.Buffer) Options {
		return Options{Dir: dir, Home: home, Env: []string{"PATH=/usr/bin"}, Log: jsonLogger(logs), Run: run.run}
	}

	t.Run("absent marker installs and writes it", func(t *testing.T) {
		dir := t.TempDir()
		run := &recordedRun{onClone: materialize(lockA)}
		result, err := Ensure(t.Context(), cfg, options(dir, run, &bytes.Buffer{}))
		if err != nil {
			t.Fatal(err)
		}
		if !result.Cloned || !result.Installed {
			t.Errorf("Ensure() = %+v, want {Cloned:true Installed:true}", result)
		}
		installs := run.installs()
		if len(installs) != 1 {
			t.Fatalf("npm calls = %d, want 1", len(installs))
		}
		call := installs[0]
		if want := []string{"npm", "ci", "--no-fund", "--no-audit"}; !slices.Equal(call.argv, want) {
			t.Errorf("argv = %v, want %v", call.argv, want)
		}
		if call.dir != dir {
			t.Errorf("cwd = %q, want %q", call.dir, dir)
		}
		if got := envValue(call.env, "CI"); got != "1" {
			t.Errorf("CI = %q, want 1", got)
		}
		wantCache := filepath.Join(home, "npm-cache")
		if got := envValue(call.env, "npm_config_cache"); got != wantCache {
			t.Errorf("npm_config_cache = %q, want %q", got, wantCache)
		}
		markerBytes, err := os.ReadFile(marker)
		if err != nil {
			t.Fatal(err)
		}
		if want := hex.EncodeToString(digestA[:]); string(markerBytes) != want {
			t.Errorf("marker = %q, want %q", markerBytes, want)
		}
	})

	t.Run("a second boot on the repository changes nothing", func(t *testing.T) {
		// The workspace dir from the previous subtest still holds the
		// repository; a fresh t.TempDir would test a different path.
		// Instead assert the same Ensure sees the repository: rerun on the
		// first subtest's dir is not reachable here, so materialize a
		// repository directly.
		dir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		run := &recordedRun{}
		result, err := Ensure(t.Context(), cfg, options(dir, run, &bytes.Buffer{}))
		if err != nil {
			t.Fatal(err)
		}
		if result != (Result{}) {
			t.Errorf("Ensure() = %+v, want the zero result", result)
		}
		if len(run.calls) != 0 {
			t.Errorf("run calls = %v, want none", run.calls)
		}
	})

	t.Run("matching digest skips the install", func(t *testing.T) {
		dir := t.TempDir()
		run := &recordedRun{onClone: materialize(lockA)}
		result, err := Ensure(t.Context(), cfg, options(dir, run, &bytes.Buffer{}))
		if err != nil {
			t.Fatal(err)
		}
		if !result.Cloned || result.Installed {
			t.Errorf("Ensure() = %+v, want {Cloned:true Installed:false}", result)
		}
		if len(run.installs()) != 0 {
			t.Errorf("npm calls = %v, want none for an unchanged lockfile", run.installs())
		}
		if len(run.clones()) != 1 {
			t.Errorf("git calls = %d, want 1", len(run.clones()))
		}
	})

	t.Run("a changed lockfile installs again", func(t *testing.T) {
		dir := t.TempDir()
		run := &recordedRun{onClone: materialize(lockB)}
		result, err := Ensure(t.Context(), cfg, options(dir, run, &bytes.Buffer{}))
		if err != nil {
			t.Fatal(err)
		}
		if !result.Cloned || !result.Installed {
			t.Errorf("Ensure() = %+v, want {Cloned:true Installed:true}", result)
		}
		if len(run.installs()) != 1 {
			t.Fatalf("npm calls = %d, want 1", len(run.installs()))
		}
		markerBytes, err := os.ReadFile(marker)
		if err != nil {
			t.Fatal(err)
		}
		if want := hex.EncodeToString(digestB[:]); string(markerBytes) != want {
			t.Errorf("marker = %q, want %q", markerBytes, want)
		}
	})

	t.Run("no lockfile installs nothing", func(t *testing.T) {
		dir := t.TempDir()
		run := &recordedRun{onClone: materialize(nil)}
		logs := &bytes.Buffer{}
		result, err := Ensure(t.Context(), cfg, options(dir, run, logs))
		if err != nil {
			t.Fatal(err)
		}
		if !result.Cloned || result.Installed {
			t.Errorf("Ensure() = %+v, want {Cloned:true Installed:false}", result)
		}
		if len(run.installs()) != 0 {
			t.Errorf("npm calls = %v, want none without a lockfile", run.installs())
		}
		if !strings.Contains(logs.String(), "package-lock.json") {
			t.Errorf("logs = %q, want a line about the missing lockfile", logs.String())
		}
	})

	t.Run("other install values run no install", func(t *testing.T) {
		dir := t.TempDir()
		run := &recordedRun{onClone: materialize(lockA)}
		result, err := Ensure(t.Context(), WorkspaceConfig{URL: cfg.URL}, options(dir, run, &bytes.Buffer{}))
		if err != nil {
			t.Fatal(err)
		}
		if !result.Cloned || result.Installed {
			t.Errorf("Ensure() = %+v, want {Cloned:true Installed:false}", result)
		}
		if len(run.installs()) != 0 {
			t.Errorf("npm calls = %v, want none", run.installs())
		}
	})
}

func TestEnsureNeverWritesTheMarkerWhenTheInstallFails(t *testing.T) {
	dir := t.TempDir()
	home := t.TempDir()
	var npmCalls int
	cfg := WorkspaceConfig{URL: "https://example.test/w.git", Install: "npm"}

	// The recorded fake materializes .git and package-lock.json on the clone,
	// so the first Ensure clones and the install leg sees a lockfile.
	materialize := func(lock []byte) func([]string) {
		return func(argv []string) {
			dir := argv[len(argv)-1]
			if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "package-lock.json"), lock, 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	rec := &recordedRun{onClone: materialize([]byte(`{"name":"w","lockfileVersion":3}`))}
	failNpm := func(ctx context.Context, d string, argv, env []string) error {
		if len(argv) > 0 && argv[0] == "npm" {
			npmCalls++
			return errors.New("npm ci failed: boom")
		}
		return rec.run(ctx, d, argv, env)
	}
	_, firstErr := Ensure(context.Background(), cfg, Options{
		Dir: dir, Home: home, Env: []string{}, Log: jsonLogger(&bytes.Buffer{}), Run: failNpm,
	})
	if firstErr == nil {
		t.Fatal("a failing install is an error, like a failing clone")
	}
	if !strings.Contains(firstErr.Error(), "npm ci failed: boom") {
		t.Fatalf("the error carries the install failure: %v", firstErr)
	}
	if npmCalls != 1 {
		t.Fatalf("the failing install runs npm ci once, got %d", npmCalls)
	}
	if _, statErr := os.Stat(filepath.Join(home, "workspace", "install")); statErr == nil {
		t.Fatal("a failing install must not write the marker")
	}

	succeedNpm := func(ctx context.Context, d string, argv, env []string) error {
		if len(argv) > 0 && argv[0] == "npm" {
			npmCalls++
		}
		return rec.run(ctx, d, argv, env)
	}
	// A second boot finds the repository the first boot cloned and is a full
	// no-op ("change nothing" when a repository sits there): the failed
	// install recovers only when the workspace is reset, not on the next boot.
	_, secondErr := Ensure(context.Background(), cfg, Options{
		Dir: dir, Home: home, Env: []string{}, Log: jsonLogger(&bytes.Buffer{}), Run: succeedNpm,
	})
	if secondErr != nil {
		t.Fatalf("second Ensure: %v", secondErr)
	}
	if npmCalls != 1 {
		t.Fatalf("the repo-present no-op must not install, got %d npm calls", npmCalls)
	}
}
