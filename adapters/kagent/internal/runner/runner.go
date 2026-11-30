// Package runner runs torus turns for kagent's harness runtime. Each turn
// gets one engine process, started in the engine's RPC mode (see pirpc) with
// the Actor's session resumed, and its records are translated into kagent's
// runtime events until the engine settles.
package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/osutil"
	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

// Defaults applied by New to the zero fields of Options.
const (
	// DefaultDataDir is the durable directory when Options.DataDir is unset.
	DefaultDataDir = "/data"
	// DefaultCancelGrace bounds the wait for the engine to settle after an
	// abort when Options.CancelGrace is unset.
	DefaultCancelGrace = 10 * time.Second
	// DefaultCommand is the torus launcher when Options.Command is unset.
	DefaultCommand = "torus"
)

// validateTimeout bounds Validate's run of the launcher.
const validateTimeout = 10 * time.Second

// validateKillGrace is how long a launcher that outlives validateTimeout is
// given after SIGTERM before it is killed.
const validateKillGrace = time.Second

// failureLimit is the longest Failure.Message kagent publishes verbatim; a
// longer or empty one is replaced by its fixed text.
const failureLimit = 512

// handledRunWindow is how long a handled prompt is watched for the run its
// extension-command handler may have started on returning: /goal and every
// roster delegation deliver their message as a follow-up, which starts one
// just after the engine answers the prompt handled.
const handledRunWindow = 3 * time.Second

// handledRunTick is how often the handled window polls the engine's state
// for a run whose agent_start record has not arrived yet.
const handledRunTick = 100 * time.Millisecond

// Options configures New. The zero value runs torus from PATH with /data as
// its durable directory.
type Options struct {
	// DataDir is the durable directory. <DataDir>/torus is the torus home
	// (config.json and the sessions directory); nothing else is written
	// outside it. Unset means DefaultDataDir.
	DataDir string
	// WorkspaceDir is the engine's working directory, created when missing.
	// Unset means <DataDir>/workspace.
	WorkspaceDir string
	// Command is the torus launcher's argv; Command[0] is the executable.
	// Unset means DefaultCommand.
	Command []string
	// Environment is the engine child's environment; nil inherits this
	// process's. The model pins are appended when a model is declared.
	Environment []string
	// Model is the model kagent's agent declaration selects. Nil, or a zero
	// model, runs the engine's own selection with no config document.
	Model *config.Model
	// ConfigJSONMerge is KAGENT_TORUS_CONFIG_JSON, an RFC 7386 merge patch
	// over the rendered torus config, applied before every turn.
	ConfigJSONMerge string
	// Logger receives the turn's log line and debug records; nil discards.
	Logger *slog.Logger
	// CancelGrace bounds the wait for the engine to settle after an abort
	// before the child is closed. Unset means DefaultCancelGrace.
	CancelGrace time.Duration
	// CommandTimeout bounds the wait for each engine command's response.
	// Unset means pirpc's default.
	CommandTimeout time.Duration
	// CloseGrace bounds each step of closing the engine child. Unset means
	// pirpc's default.
	CloseGrace time.Duration
}

// Runner runs torus turns. It implements the executor's Runner interface.
type Runner struct {
	opts     Options
	home     string // <DataDir>/torus, the torus home
	sessions string // <home>/sessions, the engine's --session-dir
	// closeClient ends a turn's child; tests replace it to inject a failure.
	closeClient func(*pirpc.Client) error
	// respond answers an extension dialog through the client; tests replace
	// it to see the answers put on the wire, which the child never echoes.
	respond func(*pirpc.Client, context.Context, string, any) error
}

// New applies the defaults and returns a runner. It fails only on an Options
// that the defaults cannot complete, such as a Command with no executable;
// it touches no file and starts no process.
func New(opts Options) (*Runner, error) {
	if len(opts.Command) == 0 {
		opts.Command = []string{DefaultCommand}
	}
	if strings.TrimSpace(opts.Command[0]) == "" {
		return nil, errors.New("runner: Options.Command[0] is empty")
	}
	if opts.DataDir == "" {
		opts.DataDir = DefaultDataDir
	}
	if opts.WorkspaceDir == "" {
		opts.WorkspaceDir = filepath.Join(opts.DataDir, "workspace")
	}
	if opts.CancelGrace <= 0 {
		opts.CancelGrace = DefaultCancelGrace
	}
	if opts.Logger == nil {
		opts.Logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	home := filepath.Join(opts.DataDir, "torus")
	return &Runner{
		opts:        opts,
		home:        home,
		sessions:    filepath.Join(home, "sessions"),
		closeClient: (*pirpc.Client).Close,
		respond:     (*pirpc.Client).ExtensionUIResponse,
	}, nil
}

var _ interface {
	Validate(context.Context) error
	Run(context.Context, runtime.Turn, runtime.EventSink) (runtime.Outcome, error)
	Close() error
} = (*Runner)(nil)

// Validate checks that the launcher runs: `<Command> --version` must exit
// zero within ten seconds. It needs no durable directory, so an operator can
// check an image before it has a volume.
func (r *Runner) Validate(ctx context.Context) error {
	validateCtx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	argv := append(slices.Clone(r.opts.Command), "--version")
	cmd := exec.CommandContext(validateCtx, argv[0], argv[1:]...)
	osutil.ConfigureProcessGroup(cmd)
	cmd.Cancel = func() error { return osutil.TerminateProcessGroup(cmd.Process) }
	cmd.WaitDelay = validateKillGrace
	cmd.Env = r.env()
	output, err := cmd.CombinedOutput()
	if validateCtx.Err() != nil {
		return fmt.Errorf("%s --version: %w", strings.Join(argv, " "), validateCtx.Err())
	}
	if err != nil {
		return fmt.Errorf("%s --version: %w\n%s", strings.Join(argv, " "), err, lastBytes(strings.TrimSpace(string(output)), failureLimit))
	}
	return nil
}

// Close releases the runner. Each turn's engine child is closed by Run, or
// by the PendingTurn of a turn that parked on a dialog, so there is nothing
// left to release; the method exists so the executor can own the runner as
// its io.Closer.
func (r *Runner) Close() error { return nil }

// Run runs one turn on a fresh engine process and returns once the engine
// has settled, failed, or been canceled through ctx. A select dialog the
// engine raises parks the turn instead: the outcome carries a PendingTurn,
// the child stays alive on the open dialog, and kagent resumes or cancels
// the turn through it.
//
// An engine failure the user should see is an Outcome.Failure; an error is
// reserved for defects (the process cannot be started, a record cannot be
// decoded) and for runtime.ErrSessionAbandoned, because kagent publishes a
// fixed message for a Run error.
func (r *Runner) Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	if err := config.MaterializeConfig(r.home, r.opts.Model, r.opts.ConfigJSONMerge); err != nil {
		return runtime.Outcome{}, fmt.Errorf("write torus config: %w", err)
	}
	if err := osutil.EnsurePrivateDir(r.sessions); err != nil {
		return runtime.Outcome{}, err
	}
	if err := os.MkdirAll(r.opts.WorkspaceDir, 0o755); err != nil {
		return runtime.Outcome{}, fmt.Errorf("create workspace %q: %w", r.opts.WorkspaceDir, err)
	}
	client, err := pirpc.Start(ctx, pirpc.Options{
		Command:        r.argv(turn),
		Dir:            r.opts.WorkspaceDir,
		Env:            r.env(),
		Logger:         r.opts.Logger,
		CommandTimeout: r.opts.CommandTimeout,
		CloseGrace:     r.opts.CloseGrace,
		// The actor's container stderr is the only place the engine's own
		// output is visible; without this a slow or broken boot is silent.
		Stderr: os.Stderr,
	})
	if err != nil {
		return runtime.Outcome{}, fmt.Errorf("start torus: %w", err)
	}
	s := newSession(r, client, turn, sink)
	parked := false
	defer func() {
		// A parked turn leaves its child alive on the open dialog; the
		// PendingTurn closes it.
		if !parked {
			s.closeQuietly()
		}
	}()
	outcome, err := s.run(ctx)
	parked = outcome.Pending != nil
	return outcome, err
}

// argv is the launcher's argv for one turn: the engine in RPC mode, writing
// sessions under the durable directory, resuming the Actor's session and
// selecting the declared model when there is one.
func (r *Runner) argv(turn runtime.Turn) []string {
	argv := append(slices.Clone(r.opts.Command), "--mode", "rpc", "--session-dir", r.sessions)
	if turn.ContinuationID != "" {
		argv = append(argv, "--session", turn.ContinuationID)
	}
	if !r.opts.Model.IsZero() {
		argv = append(argv, "--model", r.opts.Model.Ref())
	}
	return argv
}

// env is the engine child's environment: Options.Environment, or this
// process's when unset, with the declared model's pins replacing any entry
// of the same name so the Harness environment cannot point the ambient
// calls at another model.
func (r *Runner) env() []string {
	base := r.opts.Environment
	if base == nil {
		base = os.Environ()
	}
	if r.opts.Model.IsZero() {
		return base
	}
	env := make([]string, 0, len(base)+2)
	for _, entry := range base {
		if !strings.HasPrefix(entry, "TORUS_TITLE_MODEL=") && !strings.HasPrefix(entry, "TORUS_PERMISSION_MODEL=") {
			env = append(env, entry)
		}
	}
	return append(env, r.opts.Model.EnvPins()...)
}

// session is one turn on one engine child: the client, the record loop's
// channels, and the translation state. The loops run on Run's or Resume's
// goroutine; only the dialog pump runs beside them.
type session struct {
	runner *Runner
	client *pirpc.Client
	turn   runtime.Turn
	sink   runtime.EventSink
	state  *translator
	logger *slog.Logger
	// sessionID is the engine's session, bound once the prompt starts a run.
	sessionID string
	// phase is where the turn is: waiting for the prompt's answer, or
	// translating the run's records.
	phase turnPhase
	// announced says the turn's SessionStarted has been sent. A select that
	// parks the turn out of the handled window beats the window's run
	// detection, and the resume binds the continuation on its own sink.
	announced bool
	// ahead holds the records read before the run was bound: a select that
	// parks the turn inside the handled window keeps them here for the
	// resume, which translates them behind the SessionStarted it sends.
	ahead []json.RawMessage

	events  <-chan json.RawMessage
	settled <-chan pirpc.Settled
	done    <-chan *pirpc.ExitError
	// prompt delivers the Prompt call's result once, from the goroutine that
	// sent it.
	prompt chan promptResult
	// parked receives the selects the dialog pump forwards, in arrival order,
	// and closes with the child's dialogs.
	parked chan pirpc.UIRequest

	// dialogsDone closes once the dialog pump has ended, which close waits
	// for after the child is gone.
	dialogsDone chan struct{}

	// canceling is set while the cancel path runs the loop.
	canceling bool
	closed    bool
	finished  bool
}

func newSession(runner *Runner, client *pirpc.Client, turn runtime.Turn, sink runtime.EventSink) *session {
	return &session{
		runner:  runner,
		client:  client,
		turn:    turn,
		sink:    sink,
		state:   newTranslator(runner.opts.Model),
		logger:  runner.opts.Logger,
		events:  client.Events(),
		settled: client.Settled(),
		done:    client.Done(),
	}
}

// run drives the turn: the session id, the prompt, then the records.
func (s *session) run(ctx context.Context) (runtime.Outcome, error) {
	s.pumpDialogs(ctx)
	state, err := s.client.GetState(ctx)
	if err != nil {
		return s.commandFailed(ctx, "get_state", err)
	}
	if !state.Success {
		return runtime.Outcome{Failure: newFailure("torus get_state failed: %s", state.Error)}, nil
	}
	var sessionState struct {
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(state.Data, &sessionState); err != nil {
		return runtime.Outcome{}, fmt.Errorf("decode torus get_state: %w", err)
	}
	if sessionState.SessionID == "" {
		return runtime.Outcome{}, errors.New("torus reported no session id")
	}
	s.sessionID = sessionState.SessionID
	s.phase = prompting
	s.sendPrompt(ctx)
	return s.awaitPrompt(ctx, false)
}

// promptResult is what the Prompt call returned.
type promptResult struct {
	response pirpc.Response
	err      error
}

// sendPrompt sends the prompt on a goroutine that delivers the call's result
// on s.prompt. The call is detached from ctx: kagent cancels Run's context
// as soon as Run returns, and a select that parks the turn before the prompt
// is answered must leave the call pending for Resume. The call carries no
// command timeout: the engine rejects a bad prompt synchronously, so an
// unanswered prompt is an extension-command handler still at work. It ends
// with the engine's answer or the child's exit.
func (s *session) sendPrompt(ctx context.Context) {
	result := make(chan promptResult, 1)
	s.prompt = result
	go func() {
		response, err := s.client.Prompt(context.WithoutCancel(ctx), s.turn.Prompt)
		result <- promptResult{response: response, err: err}
	}()
}

// awaitPrompt waits for the engine's answer to the prompt and handles it. A
// select raised meanwhile parks the turn, which is how a slash-command
// handler's dialog is seen: the engine answers the prompt only once the
// handler has returned.
//
// resumed says the wait continues after such a park; the call that sent the
// prompt is still pending there, since it carries no command timeout. The
// wait ends with the answer, a park, the child's exit, or ctx.
func (s *session) awaitPrompt(ctx context.Context, resumed bool) (runtime.Outcome, error) {
	if resumed {
		select {
		case result := <-s.prompt:
			return s.promptAnswered(ctx, result)
		default:
		}
	}
	for {
		select {
		case result := <-s.prompt:
			return s.promptAnswered(ctx, result)
		case request, ok := <-s.parked:
			if !ok {
				s.parked = nil
				continue
			}
			return s.parkOutcome(request)
		case exit, ok := <-s.done:
			if !ok {
				s.done = nil
				continue
			}
			return s.exited(exit)
		case <-ctx.Done():
			return s.cancel(ctx)
		}
	}
}

// promptAnswered handles the engine's answer to the prompt.
func (s *session) promptAnswered(ctx context.Context, result promptResult) (runtime.Outcome, error) {
	if result.err != nil {
		return s.commandFailed(ctx, "prompt", result.err)
	}
	prompt := result.response
	if !prompt.Success {
		// Rejected before acceptance: no run started, so there is nothing to wait for.
		return runtime.Outcome{Failure: newFailure("%s", prompt.Error)}, nil
	}
	disposition, err := promptDisposition(prompt)
	if err != nil {
		return runtime.Outcome{}, err
	}
	if disposition == "handled" {
		// An extension-command handler consumed the prompt; its own run, if
		// it started one, begins just after this answer.
		return s.handled(ctx)
	}
	// started or queued: a run is under way and binds the Actor's continuation.
	return s.startRun(ctx, nil)
}

// startRun binds the Actor's continuation and drives the run to its end:
// ahead (its first records, the agent_start among them) is translated
// before the loop takes over.
func (s *session) startRun(ctx context.Context, ahead []json.RawMessage) (runtime.Outcome, error) {
	if err := s.announce(ahead); err != nil {
		return runtime.Outcome{}, err
	}
	end, outcome, err := s.translate(ctx)
	if end != turnCanceled {
		return outcome, err
	}
	return s.cancel(ctx)
}

// announce binds the Actor's continuation and translates the run's first
// records (ahead, the agent_start among them) in wire order. It runs once
// per turn: the resume of a park out of the handled window binds the turn
// itself, and the prompt's own answer arriving afterwards must not bind it
// a second time.
func (s *session) announce(ahead []json.RawMessage) error {
	if s.announced {
		return nil
	}
	if err := s.sink.SessionStarted(runtime.SessionStarted{ContinuationID: s.sessionID}); err != nil {
		return err
	}
	s.announced = true
	s.logger.Info("torus turn", "sessionId", s.sessionID, "task", s.turn.TaskID, "resumed", s.turn.ContinuationID != "")
	s.phase = translating
	for _, record := range ahead {
		if err := s.state.record(record, s.sink, s.logger); err != nil {
			return err
		}
	}
	return nil
}

// handled watches the window a handled prompt gets for the run its
// extension-command handler may have started on returning: a run announces
// itself with an agent_start record on the events, or shows in the engine's
// state as streaming. Either way the run is translated to its settle like a
// started prompt's; a window that closes without one, or a settle that
// reaches it first, ends the turn with nothing to report, as the engine's
// handled answer alone always did. A select raised meanwhile parks the turn
// on the run's phase — the prompt's answer is consumed, so the resume drives
// the record loop — with the records read so far kept for it; the child's
// exit and ctx take their own paths.
func (s *session) handled(ctx context.Context) (runtime.Outcome, error) {
	var ahead []json.RawMessage
	window := time.NewTimer(handledRunWindow)
	defer window.Stop()
	tick := time.NewTicker(handledRunTick)
	defer tick.Stop()
	for {
		select {
		case raw, ok := <-s.events:
			if !ok {
				s.events = nil
				continue
			}
			ahead = append(ahead, raw)
			if isRunStart(raw) {
				return s.startRun(ctx, ahead)
			}
		case settled, ok := <-s.settled:
			if !ok {
				s.settled = nil
				continue
			}
			// A run's agent_start precedes its settle on the wire, so the
			// records already delivered tell whether one was under way. A
			// run that settled inside the window binds the session and
			// reports the settle; a settle with no run ends the turn as the
			// handled answer alone always did.
			ahead, started := s.collectRunStart(ahead)
			if !started {
				s.logger.Info("torus prompt handled without a run", "task", s.turn.TaskID)
				return runtime.Outcome{}, nil
			}
			if err := s.announce(ahead); err != nil {
				return runtime.Outcome{}, err
			}
			outcome, err := s.settledOutcome(settled)
			return outcome, err
		case request, ok := <-s.parked:
			if !ok {
				s.parked = nil
				continue
			}
			// The select parks a turn whose answer is already consumed,
			// so the resume goes through the record loop: the run the
			// handler started, or is about to, is translated there. The
			// records read so far wait for it behind the SessionStarted
			// it sends when this park beat the detection.
			s.ahead = ahead
			s.phase = translating
			return s.parkOutcome(request)
		case exit, ok := <-s.done:
			if !ok {
				s.done = nil
				continue
			}
			return s.exited(exit)
		case <-tick.C:
			if s.streaming(ctx) {
				return s.startRun(ctx, ahead)
			}
		case <-window.C:
			s.logger.Debug("torus prompt handled without a run", "task", s.turn.TaskID)
			return runtime.Outcome{}, nil
		case <-ctx.Done():
			return s.cancel(ctx)
		}
	}
}

// isRunStart reports whether a record announces a run's start.
func isRunStart(raw json.RawMessage) bool {
	var record struct {
		Type string `json:"type"`
	}
	return json.Unmarshal(raw, &record) == nil && record.Type == "agent_start"
}

// collectRunStart reads the records the child has already delivered, without
// waiting, past them onto ahead in wire order; it reports whether a run's
// agent_start is among them.
func (s *session) collectRunStart(ahead []json.RawMessage) ([]json.RawMessage, bool) {
	for {
		select {
		case raw, ok := <-s.events:
			if !ok {
				s.events = nil
				continue
			}
			ahead = append(ahead, raw)
			if isRunStart(raw) {
				return ahead, true
			}
		default:
			return ahead, false
		}
	}
}

// streaming polls the engine's state for a run under way, the handled
// window's second signal, for a run whose agent_start record has not
// arrived yet. A state the engine will not report is no run: the window
// keeps watching.
func (s *session) streaming(ctx context.Context) bool {
	state, err := s.client.GetState(ctx)
	if err != nil || !state.Success {
		s.logger.Debug("torus handled window get_state failed", "error", err)
		return false
	}
	var data struct {
		IsStreaming bool `json:"isStreaming"`
	}
	if err := json.Unmarshal(state.Data, &data); err != nil {
		s.logger.Debug("torus handled window state does not decode", "error", err)
		return false
	}
	return data.IsStreaming
}

// promptDisposition reads the disposition of an accepted prompt. An absent
// disposition is an older engine's "started".
func promptDisposition(prompt pirpc.Response) (string, error) {
	if len(prompt.Data) == 0 {
		return "started", nil
	}
	var data struct {
		Disposition string `json:"disposition"`
	}
	if err := json.Unmarshal(prompt.Data, &data); err != nil {
		return "", fmt.Errorf("decode torus prompt response: %w", err)
	}
	if data.Disposition == "" {
		return "started", nil
	}
	return data.Disposition, nil
}

// commandFailed maps a command's transport error. The engine leaving is the
// exit path (an abandoned session when nothing was ever written); anything
// else, such as a command that was never answered, is a failure naming the
// command.
func (s *session) commandFailed(ctx context.Context, command string, err error) (runtime.Outcome, error) {
	if ctx.Err() != nil {
		return s.cancel(ctx)
	}
	var exit *pirpc.ExitError
	if errors.As(err, &exit) {
		return s.exited(exit)
	}
	return runtime.Outcome{Failure: newFailure("torus %s: %v", command, err)}, nil
}

// turnEnd is why the record loop stopped.
type turnEnd int

const (
	// turnSettled: the engine settled the turn; outcome is final.
	turnSettled turnEnd = iota
	// turnExited: the engine left before settling; outcome or err is final.
	turnExited
	// turnCanceled: ctx ended; the cancel path takes over.
	turnCanceled
	// turnParked: a select waits for kagent's user; outcome carries it.
	turnParked
	// turnDefect: the loop could not continue; err is final.
	turnDefect
)

// translate reads the child's records until the turn settles, the child
// exits, or ctx ends. The engine stays alive after a settle, so settling
// never waits for the exit.
func (s *session) translate(ctx context.Context) (turnEnd, runtime.Outcome, error) {
	for {
		select {
		case raw, ok := <-s.events:
			if !ok {
				s.events = nil
				continue
			}
			if err := s.state.record(raw, s.sink, s.logger); err != nil {
				return turnDefect, runtime.Outcome{}, err
			}
		case settled, ok := <-s.settled:
			if !ok {
				s.settled = nil
				continue
			}
			if err := s.drain(ctx); err != nil {
				return turnDefect, runtime.Outcome{}, err
			}
			outcome, err := s.settledOutcome(settled)
			return turnSettled, outcome, err
		case exit, ok := <-s.done:
			if !ok {
				s.done = nil
				continue
			}
			if err := s.drain(ctx); err != nil {
				return turnDefect, runtime.Outcome{}, err
			}
			// A settle written just before the exit is still a settle.
			select {
			case settled, ok := <-s.settled:
				if ok {
					outcome, err := s.settledOutcome(settled)
					return turnSettled, outcome, err
				}
			default:
			}
			outcome, err := s.exited(exit)
			return turnExited, outcome, err
		case request, ok := <-s.parked:
			if !ok {
				s.parked = nil
				continue
			}
			if s.canceling {
				s.dismiss(ctx, request)
				continue
			}
			outcome, err := s.parkOutcome(request)
			return turnParked, outcome, err
		case <-ctx.Done():
			return turnCanceled, runtime.Outcome{}, nil
		}
	}
}

// drain translates every record already delivered and not yet read. It never
// waits: the client's reader delivers in wire order, so by the time a settle
// or an exit is visible, everything the child wrote before it is buffered.
func (s *session) drain(ctx context.Context) error {
	for {
		select {
		case raw, ok := <-s.events:
			if !ok {
				s.events = nil
				continue
			}
			if err := s.state.record(raw, s.sink, s.logger); err != nil {
				return err
			}
		default:
			return nil
		}
	}
}

// parkedBuffer bounds the selects waiting for the turn's loop. The engine
// raises one dialog at a time, so a queue this deep means nobody is driving
// the turn; the overflow is dismissed like the other dialogs.
const parkedBuffer = 16

// pumpDialogs owns the child's dialogs from its start until it is closed,
// beside Run and Resume: a confirm, input, or editor is answered cancelled
// at once, so the engine never parks on an answer nobody will give, and a
// select is forwarded to the parked channel, where the turn's loop parks the
// task for kagent's user. It runs beside the loops rather than inside them
// because the engine raises a slash-command handler's dialog before it
// answers the prompt.
func (s *session) pumpDialogs(ctx context.Context) {
	dialogs := s.client.Dialogs()
	parked := make(chan pirpc.UIRequest, parkedBuffer)
	s.parked = parked
	s.dialogsDone = make(chan struct{})
	go func() {
		defer close(s.dialogsDone)
		defer close(parked)
		ctx := context.WithoutCancel(ctx)
		for request := range dialogs {
			if request.Method == "select" {
				select {
				case parked <- request:
					s.logger.Debug("torus select forwarded", "id", request.ID)
					continue
				default:
					s.logger.Debug("torus select queue full; dismissed", "id", request.ID)
				}
			}
			s.dismiss(ctx, request)
		}
	}()
}

// dismiss answers a dialog with cancelled, so the engine goes on: automode
// reads a dismissed select as a denial.
func (s *session) dismiss(ctx context.Context, request pirpc.UIRequest) {
	s.logger.Debug("torus dialog dismissed", "method", request.Method, "id", request.ID)
	s.answer(ctx, request.ID, nil)
}

// answer sends a dialog's response; a nil value dismisses it.
func (s *session) answer(ctx context.Context, id string, value any) {
	respond := s.runner.respond
	if respond == nil {
		respond = (*pirpc.Client).ExtensionUIResponse
	}
	if err := respond(s.client, ctx, id, value); err != nil {
		s.logger.Debug("torus dialog answer not delivered", "id", id, "error", err)
	}
}

func (s *session) settledOutcome(settled pirpc.Settled) (runtime.Outcome, error) {
	reason := endSettled
	if settled.Aborted {
		reason = endAborted
	}
	if err := s.finish(reason); err != nil {
		return runtime.Outcome{}, err
	}
	if !s.canceling {
		if failure := s.state.failure(); failure != nil {
			return runtime.Outcome{Failure: failure}, nil
		}
	}
	return runtime.Outcome{}, nil
}

// exited judges the child leaving before the settle. A resumed session the
// engine never wrote a record for is the engine refusing the session id, which
// kagent maps onto its abandoned-session failure; any other exit is a
// failure carrying the code and the end of stderr. During a cancellation the
// exit is expected, so the cancel path keeps the say on what the turn left
// open.
func (s *session) exited(exit *pirpc.ExitError) (runtime.Outcome, error) {
	if exit == nil {
		exit = &pirpc.ExitError{Code: -1}
	}
	if s.canceling {
		// The cancel path keeps the say on what the turn left open.
		s.logger.Debug("torus exited during the cancellation", "code", exit.Code, "stderr", strings.TrimSpace(exit.Stderr))
		return runtime.Outcome{}, nil
	}
	s.logger.Warn("torus exited before the turn settled", "code", exit.Code, "stderr", strings.TrimSpace(exit.Stderr))
	if err := s.finish(endCrashed); err != nil {
		return runtime.Outcome{}, err
	}
	if s.turn.ContinuationID != "" && s.state.abandoned() && strings.Contains(exit.Stderr, "No session found matching") {
		return runtime.Outcome{}, fmt.Errorf("%w: %v", runtime.ErrSessionAbandoned, exit)
	}
	// A retry failure the engine reported before it left is the better reason
	// than the exit itself.
	if failure := s.state.failure(); failure != nil {
		return runtime.Outcome{Failure: failure}, nil
	}
	return runtime.Outcome{Failure: newExitFailure(exit)}, nil
}

// finish emits what the turn left open, once per turn.
func (s *session) finish(reason endReason) error { return s.finishOn(s.sink, reason) }

// finishOn is finish on a given sink.
func (s *session) finishOn(sink runtime.EventSink, reason endReason) error {
	if s.finished {
		return nil
	}
	s.finished = true
	return s.state.finish(sink, reason)
}

// closeQuietly is close with its failure logged, for the paths that have no
// caller left to tell.
func (s *session) closeQuietly() {
	if err := s.close(); err != nil {
		s.logger.Debug("torus child close failed", "error", err)
	}
}

// close ends the child and releases its pipes; later calls are no-ops.
func (s *session) close() error {
	if s.closed {
		return nil
	}
	s.closed = true
	err := s.runner.closeClient(s.client)
	if s.dialogsDone != nil {
		<-s.dialogsDone
	}
	return err
}

// newFailure builds a Failure whose Message kagent publishes verbatim: the
// formatted text, trimmed, valid UTF-8, and at most failureLimit bytes. The
// text is kept from its start, where an engine error names its reason.
func newFailure(format string, args ...any) *runtime.Failure {
	message := cleanText(fmt.Sprintf(format, args...))
	if message == "" {
		// kagent publishes an empty message as a generic failure; name the cause.
		message = "torus reported a failure without a reason"
	}
	if len(message) > failureLimit {
		return &runtime.Failure{Message: firstBytes(message, failureLimit-utf8.RuneLen('…')) + "…"}
	}
	return &runtime.Failure{Message: message}
}

// newExitFailure is the failure of a child that left before the settle: the
// exit on the first line and the end of stderr after it, since a crash names
// its reason last. A long stderr is cut in the middle, keeping both ends.
func newExitFailure(exit *pirpc.ExitError) *runtime.Failure {
	var line string
	if exit.Code < 0 {
		line = "torus was killed before the turn settled"
	} else {
		line = fmt.Sprintf("torus exited with code %d before the turn settled", exit.Code)
	}
	tail := cleanText(exit.Stderr)
	if tail == "" {
		return &runtime.Failure{Message: line}
	}
	if len(line)+1+utf8.RuneLen('…')+len(tail) > failureLimit {
		tail = "…" + lastBytes(tail, failureLimit-len(line)-1-utf8.RuneLen('…'))
	}
	return &runtime.Failure{Message: line + "\n" + tail}
}

// cleanText trims a message and makes it valid UTF-8.
func cleanText(text string) string {
	return strings.ToValidUTF8(strings.TrimSpace(text), "\uFFFD")
}

// firstBytes returns the first limit bytes of text, cut on a rune boundary.
func firstBytes(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}

// lastBytes returns the last limit bytes of text, cut on a rune boundary.
func lastBytes(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	start := len(text) - limit
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	return text[start:]
}
