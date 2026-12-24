// Package workspace brings the repository a kagent Harness names through
// KAGENT_TORUS_WORKSPACE_JSON into the engine's workspace: one clone into an
// empty directory, and one npm install gated by a lockfile-digest marker.
package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// WorkspaceConfig is the decoded KAGENT_TORUS_WORKSPACE_JSON: the repository
// to clone, an optional ref to check out, and an optional install to run.
type WorkspaceConfig struct {
	URL     string
	Ref     string
	Install string
}

// Options configures Ensure.
type Options struct {
	// Dir is the workspace directory the repository is cloned into.
	Dir string
	// Home is the torus home; the install marker lives at
	// <Home>/workspace/install and the npm cache at <Home>/npm-cache.
	Home string
	// Env is the base environment for every command; the package adds only
	// its own keys on top of a copy.
	Env []string
	// Log receives progress lines; nil discards them.
	Log *slog.Logger
	// Run execs one command: argv in dir with env. Tests replace it; the
	// entrypoint passes a real os/exec runner.
	Run func(context.Context, string, []string, []string) error
}

// Result reports what Ensure did.
type Result struct {
	// Cloned is true when this call cloned the repository.
	Cloned bool
	// Installed is true when this call ran the npm install.
	Installed bool
}

// rawConfig is the JSON object Parse accepts; DisallowUnknownFields rejects
// anything beyond these three keys.
type rawConfig struct {
	URL     string `json:"url"`
	Ref     string `json:"ref"`
	Install string `json:"install"`
}

// Parse decodes KAGENT_TORUS_WORKSPACE_JSON. An unset or blank value yields
// the zero config with no error (an empty configuration, today's behavior).
func Parse(src string) (WorkspaceConfig, error) {
	if strings.TrimSpace(src) == "" {
		return WorkspaceConfig{}, nil
	}
	var raw rawConfig
	decoder := json.NewDecoder(strings.NewReader(src))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&raw); err != nil {
		return WorkspaceConfig{}, fmt.Errorf("parse KAGENT_TORUS_WORKSPACE_JSON: %w", err)
	}
	if err := decoder.Decode(&raw); !errors.Is(err, io.EOF) {
		return WorkspaceConfig{}, errors.New("parse KAGENT_TORUS_WORKSPACE_JSON: trailing data after the JSON object")
	}
	if (raw.Ref != "" || raw.Install != "") && raw.URL == "" {
		return WorkspaceConfig{}, errors.New("parse KAGENT_TORUS_WORKSPACE_JSON: url is required when ref or install is set")
	}
	switch raw.Install {
	case "", "npm":
	default:
		return WorkspaceConfig{}, fmt.Errorf("parse KAGENT_TORUS_WORKSPACE_JSON: install %q is not npm", raw.Install)
	}
	return WorkspaceConfig{URL: raw.URL, Ref: raw.Ref, Install: raw.Install}, nil
}

// Ensure prepares the workspace: it clones cfg.URL into opts.Dir when the
// directory is empty, refuses a directory that holds files but no
// repository, and changes nothing when a repository already sits there.
// With Install "npm" and a package-lock.json present, it runs npm ci
// exactly when the lockfile's SHA-256 digest differs from the marker at
// <Home>/workspace/install, then rewrites the marker.
func Ensure(ctx context.Context, cfg WorkspaceConfig, opts Options) (Result, error) {
	log := opts.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	run := opts.Run
	if run == nil {
		run = execRun
	}
	if err := os.MkdirAll(opts.Dir, 0o755); err != nil {
		return Result{}, fmt.Errorf("create workspace directory %q: %w", opts.Dir, err)
	}
	entries, err := os.ReadDir(opts.Dir)
	if err != nil {
		return Result{}, fmt.Errorf("read workspace directory %q: %w", opts.Dir, err)
	}
	holdsFiles, holdsRepository := false, false
	for _, entry := range entries {
		holdsFiles = true
		if entry.Name() == ".git" {
			holdsRepository = true
		}
	}
	if holdsRepository {
		return Result{}, nil
	}
	if holdsFiles {
		return Result{}, fmt.Errorf("workspace directory %q holds files but no repository; remove them before cloning", opts.Dir)
	}

	argv := []string{"git", "clone"}
	if cfg.Ref != "" {
		argv = append(argv, "--branch", cfg.Ref)
	}
	// The `--` terminator keeps a dash-leading URL from parsing as a git
	// option: everything after it is positional.
	argv = append(argv, "--", cfg.URL, opts.Dir)
	env := append(slices.Clone(opts.Env), "GIT_TERMINAL_PROMPT=0")
	if err := run(ctx, filepath.Dir(opts.Dir), argv, env); err != nil {
		return Result{}, fmt.Errorf("clone %s into %q: %w", cfg.URL, opts.Dir, err)
	}
	result := Result{Cloned: true}

	if cfg.Install != "npm" {
		return result, nil
	}
	lockPath := filepath.Join(opts.Dir, "package-lock.json")
	lock, err := os.ReadFile(lockPath)
	if errors.Is(err, fs.ErrNotExist) {
		log.InfoContext(ctx, "no package-lock.json in the workspace; skipping the npm install", "dir", opts.Dir)
		return result, nil
	}
	if err != nil {
		return result, fmt.Errorf("read %q: %w", lockPath, err)
	}
	digest := sha256.Sum256(lock)
	markerDir := filepath.Join(opts.Home, "workspace")
	markerPath := filepath.Join(markerDir, "install")
	marker, err := os.ReadFile(markerPath)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return result, fmt.Errorf("read install marker %q: %w", markerPath, err)
	}
	if bytes.Equal(marker, []byte(hex.EncodeToString(digest[:]))) {
		return result, nil
	}
	installEnv := append(slices.Clone(opts.Env), "CI=1", "npm_config_cache="+filepath.Join(opts.Home, "npm-cache"))
	if err := run(ctx, opts.Dir, []string{"npm", "ci", "--no-fund", "--no-audit"}, installEnv); err != nil {
		return result, fmt.Errorf("npm ci in %q: %w", opts.Dir, err)
	}
	if err := os.MkdirAll(markerDir, 0o700); err != nil {
		return result, fmt.Errorf("create install marker directory %q: %w", markerDir, err)
	}
	if err := os.WriteFile(markerPath, []byte(hex.EncodeToString(digest[:])), 0o600); err != nil {
		return result, fmt.Errorf("write install marker %q: %w", markerPath, err)
	}
	return Result{Cloned: true, Installed: true}, nil
}

// execRun is the real runner: argv in dir with env, combined output carried
// into the error.
func execRun(ctx context.Context, dir string, argv, env []string) error {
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
