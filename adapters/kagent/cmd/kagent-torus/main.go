// Command kagent-torus runs the torus harness runtime adapter for kagent.
//
// The entrypoint flow and the startMetrics interceptor follow kagent's
// go/harness/claude/cmd/main.go (github.com/kagent-dev/kagent, Apache-2.0,
// v1.1.0).
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	"github.com/kagent-dev/kagent/go/adk/pkg/app"
	"github.com/kagent-dev/kagent/go/adk/pkg/bootstrap"
	"github.com/kagent-dev/kagent/go/pkg/logging"
	"github.com/kagent-dev/kagent/go/pkg/telemetry"

	contract "github.com/kagent-dev/kagent/go/api/bootstrap"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/executor"
	"github.com/tankdonut/torus/adapters/kagent/internal/workspace"
)

const (
	dataDir     = "/data"
	privatePort = "80"
)

// The tests replace these seams to observe run without spawning torus,
// git, or npm, and without touching the network.
var (
	bootstrapFromEnvironment = bootstrap.FromEnvironment
	executorNew              = executor.New
	workspaceEnsure          = workspace.Ensure
)

func main() {
	check := flag.Bool("check", false, "validate configuration and the torus installation, then exit")
	flag.Parse()
	logger, err := logging.New(os.Stderr, "info")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx := logging.IntoContext(context.Background(), logger)
	if err := run(ctx, *check, os.Getenv, os.Environ()); err != nil {
		logger.ErrorContext(ctx, "torus harness stopped", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, check bool, getenv func(string) string, environment []string) error {
	// The bootstrap loader reports an unset descriptor only as a malformed one,
	// so the variable is named here.
	if strings.TrimSpace(getenv(contract.Environment)) == "" {
		return fmt.Errorf("%s is required", contract.Environment)
	}
	bundle, err := bootstrapFromEnvironment(ctx, getenv)
	if err != nil {
		return err
	}
	// The workspace parse runs before anything else uses the bundle, so a
	// malformed value fails loudly, under --check too.
	workspaceCfg, err := workspace.Parse(getenv("KAGENT_TORUS_WORKSPACE_JSON"))
	if err != nil {
		return err
	}
	configJSON, agentCardJSON := bundle.ConfigJson, bundle.AgentCardJson
	var card a2atype.AgentCard
	if err := json.Unmarshal(agentCardJSON, &card); err != nil {
		return fmt.Errorf("decode agent card: %w", err)
	}
	if strings.TrimSpace(card.Name) == "" {
		return fmt.Errorf("agent card name is required")
	}
	// Telemetry identity and capture policy are compiled into the runtime
	// configuration, so the configuration is read before tracing starts.
	cfg, err := config.Parse(configJSON, environment)
	if err != nil {
		return err
	}
	logger, err := logging.New(os.Stderr, cmp.Or(cfg.LogLevel, "info"), logging.WithOTLP(cfg.RuntimeTelemetry.ExporterConfig().BridgeLogs))
	if err != nil {
		return err
	}
	ctx = logging.IntoContext(ctx, logger)
	providers, err := telemetry.Init(ctx, telemetry.Options{
		Config: cfg.RuntimeTelemetry.ExporterConfig(), Identity: cfg.RuntimeTelemetry.ResourceIdentity(), Defaults: cfg.RuntimeTelemetry.ResourceDefaults(card.Name),
		// Substrate restores every session from one snapshot taken after Init, so metrics started
		// here would give all sessions one identity and their totals would overwrite each other.
		DeferMetrics: true,
	})
	if err != nil {
		logging.FromContext(ctx).ErrorContext(ctx, "failed to initialize harness telemetry", "error", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := providers.Shutdown(shutdownCtx); err != nil {
			logging.FromContext(ctx).ErrorContext(ctx, "failed to shutdown harness telemetry", "error", err)
		}
	}()

	// One directory for both the clone target and the engine's working
	// directory, so a future default move cannot split the two.
	workspaceDir := filepath.Join(dataDir, "workspace")
	if workspaceCfg != (workspace.WorkspaceConfig{}) && !check {
		logger := logging.FromContext(ctx)
		result, err := workspaceEnsure(ctx, workspaceCfg, workspace.Options{
			Dir: workspaceDir, Home: filepath.Join(dataDir, "torus"), Env: environment,
			Log: logger, Run: execCommand,
		})
		if err != nil {
			return err
		}
		logger.InfoContext(ctx, "workspace ready", "cloned", result.Cloned, "installed", result.Installed)
	}
	exec, closer, err := executorNew(ctx, executor.ExecutorConfig{
		DataDir: dataDir, WorkspaceDir: workspaceDir, Environment: environment,
		Model: cfg.Model, ConfigJSONMerge: getenv("KAGENT_TORUS_CONFIG_JSON"),
		Logger: logging.FromContext(ctx), Telemetry: cfg.RuntimeTelemetry,
	})
	if err != nil {
		return err
	}
	defer closer.Close()
	if check {
		return nil
	}
	application, err := app.New(app.AppConfig{
		AgentCard: card, Port: privatePort, AppName: card.Name, ControlPlaneURL: cfg.ControlPlaneURL, MaxContentLength: cfg.MaxContentLength,
		Logger: logging.FromContext(ctx), Telemetry: cfg.RuntimeTelemetry, Flush: providers.ForceFlush,
		HandlerOpts: []a2asrv.RequestHandlerOption{a2asrv.WithExecutorContextInterceptor(startMetrics(providers.StartMetrics))},
	}, exec)
	if err != nil {
		return fmt.Errorf("construct private A2A app: %w", err)
	}
	return application.Run()
}

// execCommand runs argv in dir with env and carries the combined output
// into the error.
func execCommand(ctx context.Context, dir string, argv, env []string) error {
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Dir = dir
	cmd.Env = env
	output, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return fmt.Errorf("%s: %w", strings.Join(argv, " "), ctx.Err())
	}
	return fmt.Errorf("%s: %w\n%s", strings.Join(argv, " "), err, strings.TrimSpace(string(output)))
}

// startMetrics starts metrics on the first execution, which runs after the snapshot restore.
type startMetrics func()

func (start startMetrics) Intercept(ctx context.Context, _ *a2asrv.ExecutorContext) (context.Context, error) {
	start()
	return ctx, nil
}
