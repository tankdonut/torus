package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

// These tests boot the real engine through the repo's launcher. They always
// run where the launcher exists, cost no model tokens (a prompt with no
// credential is rejected before any run, and the model-selection check sends
// no prompt), and never inherit the developer's provider keys: the child's
// environment is exactly what liveEnvironment builds.

const (
	liveDeadline    = 60 * time.Second
	liveBootTimeout = 45 * time.Second
	liveModelID     = "glm-5.3"
)

// packageDir is this package's directory, wherever go test ran from.
func packageDir(t *testing.T) string {
	t.Helper()
	_, file, _, _ := goruntime.Caller(0)
	return filepath.Dir(file)
}

// liveLauncher skips the test when the repo's launcher is not on disk, so
// the Go module still tests standalone outside the repository. The path is
// the module root's ../../runtime/bin/torus.mjs, resolved from this package
// so the tests work from `go test ./...` and from the package directory.
func liveLauncher(t *testing.T) string {
	t.Helper()
	path := filepath.Join(packageDir(t), "..", "..", "..", "..", "runtime", "bin", "torus.mjs")
	if _, err := os.Stat(path); err != nil {
		t.Skipf("the torus launcher is not at %s: %v", path, err)
	}
	return path
}

// liveEnvironment is the engine child's whole environment: a throwaway home
// and torus home, the launcher's node, and the noise the headless run does
// not need, plus the model pins when a model is declared.
func liveEnvironment(t *testing.T, dataDir string, model *config.Model) []string {
	t.Helper()
	home := filepath.Join(dataDir, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	env := []string{
		"HOME=" + home,
		"PATH=" + os.Getenv("PATH"),
		"TORUS_HOME=" + filepath.Join(dataDir, "torus"),
		"TORUS_NOTIFY=0",
		"TORUS_TMUX=0",
	}
	if !model.IsZero() {
		env = append(env, model.EnvPins()...)
	}
	return env
}

func liveOptions(t *testing.T, dataDir string, model *config.Model) Options {
	t.Helper()
	return Options{
		DataDir:        dataDir,
		WorkspaceDir:   liveWorkspace(t, dataDir),
		Command:        []string{"node", liveLauncher(t)},
		Environment:    liveEnvironment(t, dataDir, model),
		Logger:         slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		CommandTimeout: liveBootTimeout,
		CloseGrace:     5 * time.Second,
	}
}

// liveWorkspace is the engine's working directory under the temp data dir.
func liveWorkspace(t *testing.T, dataDir string) string {
	t.Helper()
	dir := filepath.Join(dataDir, "workspace")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func liveContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), liveDeadline)
	t.Cleanup(cancel)
	return ctx
}

func TestLiveValidate(t *testing.T) {
	r, err := New(liveOptions(t, t.TempDir(), nil))
	if err != nil {
		t.Fatal(err)
	}
	if err := r.Validate(liveContext(t)); err != nil {
		t.Fatalf("Validate() error = %v", err)
	}
}

func TestLiveRejectedPrompt(t *testing.T) {
	dataDir := t.TempDir()
	r, err := New(liveOptions(t, dataDir, nil))
	if err != nil {
		t.Fatal(err)
	}
	sink := &recordingSink{}
	outcome, err := r.Run(liveContext(t), runtime.Turn{TaskID: "live-1", Prompt: "hello"}, sink)
	if err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	if outcome.Failure == nil || !strings.Contains(outcome.Failure.Message, "No API key found") {
		t.Fatalf("Outcome = %#v, want the engine's rejection naming the missing key", outcome)
	}
	if len(sink.events) != 0 {
		t.Errorf("sink = %v, want nothing for a prompt that never ran", sink.kinds())
	}
	t.Logf("live rejection: %q", outcome.Failure.Message)
}

func TestLiveModelSelect(t *testing.T) {
	dataDir := t.TempDir()
	home := filepath.Join(dataDir, "torus")
	model := &config.Model{Provider: "kagent-openai", ID: liveModelID, API: "openai-completions", BaseURL: "https://api.openai.com/v1"}
	if err := config.MaterializeConfig(home, model, ""); err != nil {
		t.Fatal(err)
	}
	written, err := os.ReadFile(filepath.Join(home, "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	golden, err := os.ReadFile(filepath.Join(packageDir(t), "..", "config", "testdata", "model-openai.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(written, golden) {
		t.Fatalf("config.json = %s, want the golden OpenAI document %s", written, golden)
	}

	ctx := liveContext(t)
	client, err := pirpc.Start(ctx, pirpc.Options{
		Command:        []string{"node", liveLauncher(t), "--mode", "rpc", "--no-session", "--model", model.Ref()},
		Dir:            liveWorkspace(t, dataDir),
		Env:            liveEnvironment(t, dataDir, model),
		Logger:         slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		CommandTimeout: liveBootTimeout,
		CloseGrace:     5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Start() error = %v", err)
	}
	defer func() { _ = client.Close() }()
	state, err := client.GetState(ctx)
	if err != nil {
		t.Fatalf("GetState() error = %v", err)
	}
	if !state.Success {
		t.Fatalf("GetState() = %#v", state)
	}
	var data struct {
		Model *struct {
			Provider string `json:"provider"`
			ID       string `json:"id"`
		} `json:"model"`
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(state.Data, &data); err != nil {
		t.Fatalf("decode get_state: %v", err)
	}
	t.Logf("live get_state model: %s", state.Data)
	if data.Model == nil || data.Model.Provider != model.Provider || data.Model.ID != liveModelID {
		t.Fatalf("get_state.model = %+v, want %s", data.Model, model.Ref())
	}
	if data.SessionID == "" {
		t.Error("get_state reported no session id")
	}
}
