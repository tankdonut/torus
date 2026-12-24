package main

import (
	"context"
	"errors"
	"io"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	a2asrv "github.com/a2aproject/a2a-go/v2/a2asrv"
	"github.com/kagent-dev/kagent/go/api/bootstrap"
	runtimev1 "github.com/kagent-dev/kagent/go/api/gen/kagent/runtime/v1"

	"github.com/tankdonut/torus/adapters/kagent/internal/executor"
	"github.com/tankdonut/torus/adapters/kagent/internal/workspace"
)

func TestRunRequiresBootstrap(t *testing.T) {
	for _, value := range []string{"", "   "} {
		err := run(t.Context(), true, func(string) string { return value }, nil)
		if err == nil || !strings.Contains(err.Error(), "KAGENT_BOOTSTRAP_JSON") {
			t.Errorf("run() with descriptor %q error = %v, want one naming KAGENT_BOOTSTRAP_JSON", value, err)
		}
	}
}

// nopCloser stands in for the runner the executor build returns.
type nopCloser struct{}

func (nopCloser) Close() error { return nil }

// stubBundle replaces the bundle load for one test: the bundle's card names
// an agent and its empty config document parses, so run reaches the
// workspace parse.
func stubBundle(t *testing.T) {
	t.Helper()
	original := bootstrapFromEnvironment
	bootstrapFromEnvironment = func(context.Context, func(string) string) (*runtimev1.BootstrapBundle, error) {
		return &runtimev1.BootstrapBundle{
			ConfigJson: []byte(`{}`), AgentCardJson: []byte(`{"name":"test-agent"}`),
		}, nil
	}
	t.Cleanup(func() { bootstrapFromEnvironment = original })
}

// stubExecutor replaces the executor build for one test: it returns err, so
// run stops before the A2A app is constructed.
func stubExecutor(t *testing.T, err error) {
	t.Helper()
	original := executorNew
	executorNew = func(context.Context, executor.ExecutorConfig) (a2asrv.AgentExecutor, io.Closer, error) {
		return nil, nopCloser{}, err
	}
	t.Cleanup(func() { executorNew = original })
}

// stubWorkspaceEnsure replaces the ensure seam for one test and records the
// calls run made.
func stubWorkspaceEnsure(t *testing.T) *[]workspaceCall {
	t.Helper()
	original := workspaceEnsure
	calls := &[]workspaceCall{}
	workspaceEnsure = func(ctx context.Context, cfg workspace.WorkspaceConfig, opts workspace.Options) (workspace.Result, error) {
		*calls = append(*calls, workspaceCall{cfg: cfg, opts: opts})
		return workspace.Result{Cloned: true, Installed: true}, nil
	}
	t.Cleanup(func() { workspaceEnsure = original })
	return calls
}

// workspaceCall is one Ensure call run made.
type workspaceCall struct {
	cfg  workspace.WorkspaceConfig
	opts workspace.Options
}

func getenvStub(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func TestRunCheckRejectsABadWorkspaceConfig(t *testing.T) {
	t.Setenv("OTEL_SDK_DISABLED", "true")
	stubBundle(t)
	stubExecutor(t, nil)
	ensureCalls := stubWorkspaceEnsure(t)
	err := run(t.Context(), true, getenvStub(map[string]string{
		bootstrap.Environment:         "descriptor",
		"KAGENT_TORUS_WORKSPACE_JSON": "{not json",
	}), nil)
	if err == nil || !strings.Contains(err.Error(), "KAGENT_TORUS_WORKSPACE_JSON") {
		t.Errorf("run() error = %v, want one naming KAGENT_TORUS_WORKSPACE_JSON", err)
	}
	if len(*ensureCalls) != 0 {
		t.Errorf("workspaceEnsure calls = %d, want 0 under --check", len(*ensureCalls))
	}
}

func TestRunCheckNeverEnsures(t *testing.T) {
	t.Setenv("OTEL_SDK_DISABLED", "true")
	stubBundle(t)
	stubExecutor(t, nil)
	ensureCalls := stubWorkspaceEnsure(t)
	err := run(t.Context(), true, getenvStub(map[string]string{
		bootstrap.Environment:         "descriptor",
		"KAGENT_TORUS_WORKSPACE_JSON": `{"url":"https://example.com/repo"}`,
	}), nil)
	if err != nil {
		t.Fatalf("run() error = %v, want nil", err)
	}
	if len(*ensureCalls) != 0 {
		t.Errorf("workspaceEnsure calls = %d, want 0 under --check", len(*ensureCalls))
	}
}

func TestRunEnsuresBeforeTheExecutor(t *testing.T) {
	t.Setenv("OTEL_SDK_DISABLED", "true")
	stubBundle(t)
	stubExecutor(t, errors.New("stubbed executor"))
	ensureCalls := stubWorkspaceEnsure(t)
	environment := []string{"PATH=/usr/bin"}
	err := run(t.Context(), false, getenvStub(map[string]string{
		bootstrap.Environment:         "descriptor",
		"KAGENT_TORUS_WORKSPACE_JSON": `{"url":"https://example.com/repo","ref":"main","install":"npm"}`,
	}), environment)
	if err == nil || !strings.Contains(err.Error(), "stubbed executor") {
		t.Errorf("run() error = %v, want the stubbed executor failure", err)
	}
	if len(*ensureCalls) != 1 {
		t.Fatalf("workspaceEnsure calls = %d, want 1", len(*ensureCalls))
	}
	call := (*ensureCalls)[0]
	if want := (workspace.WorkspaceConfig{URL: "https://example.com/repo", Ref: "main", Install: "npm"}); call.cfg != want {
		t.Errorf("cfg = %+v, want %+v", call.cfg, want)
	}
	if want := filepath.Join(dataDir, "workspace"); call.opts.Dir != want {
		t.Errorf("Dir = %q, want %q", call.opts.Dir, want)
	}
	if want := filepath.Join(dataDir, "torus"); call.opts.Home != want {
		t.Errorf("Home = %q, want %q", call.opts.Home, want)
	}
	if !slices.Equal(call.opts.Env, environment) {
		t.Errorf("Env = %v, want %v", call.opts.Env, environment)
	}
}
