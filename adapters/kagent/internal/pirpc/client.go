// Package pirpc drives torus in the engine's RPC mode (`torus --mode rpc`).
//
// The child speaks strict JSONL. A command is one line on stdin,
// {"id":"1","type":"get_state"}, with the command's own fields at the top
// level; its answer is one line on stdout, a response record that repeats the
// id, so answers are correlated by id rather than by order. Every stdout line
// is one JSON object split on LF only (a CR before it is dropped); U+2028 and
// U+2029 inside strings are not record boundaries.
//
// Start spawns the child in its own process group and returns a Client that
// sorts the records: a response goes to the command waiting for it;
// agent_settled ends a turn (Settled); an extension_ui_request for a dialog
// method parks the engine until answered (Dialogs); everything else,
// including fire-and-forget UI records, is an event (Events). A turn is
// Prompt, then draining Events until Settled fires. GetState is how the
// session id is found.
//
// Shutdown follows the engine's contract. Closing stdin asks for an orderly
// exit, SIGTERM to the process group is the fallback after a grace period,
// and SIGKILL ends a child that ignores both. Done reports how the child
// ended, whichever way that was.
package pirpc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/tankdonut/torus/adapters/kagent/internal/osutil"
)

// DefaultCommandTimeout bounds the wait for a command's response when
// Options.CommandTimeout is unset.
const DefaultCommandTimeout = 15 * time.Second

// DefaultCloseGrace is the wait after each Close step when Options.CloseGrace
// is unset.
const DefaultCloseGrace = 5 * time.Second

// stderrCap bounds the stderr an ExitError carries.
const stderrCap = 64 * 1024

// Channel buffers. The reader goroutine must never block on a consumer, or
// a consumer that is itself waiting for a command response would deadlock
// the client, so it drops what does not fit and logs the drop.
const (
	eventBuffer   = 4096
	dialogBuffer  = 64
	settledBuffer = 64
)

// Options configures Start.
type Options struct {
	// Command is the child's argv; Command[0] is the executable.
	Command []string
	// Dir is the child's working directory. Empty means the parent's.
	Dir string
	// Env is the child's environment. Nil inherits the parent's.
	Env []string
	// Stderr, when non-nil, receives a copy of the child's stderr as it
	// arrives. The client keeps its own bounded tail either way.
	Stderr io.Writer
	// Logger receives fire-and-forget UI records, responses nobody is
	// waiting for, and every event's type at debug level. Nil discards.
	Logger *slog.Logger
	// CommandTimeout bounds the wait for each command's response. Zero
	// means DefaultCommandTimeout.
	CommandTimeout time.Duration
	// CloseGrace is how long Close waits after closing stdin, after
	// SIGTERM, and after SIGKILL. Zero means DefaultCloseGrace.
	CloseGrace time.Duration
}

// Response is the answer to one command.
type Response struct {
	// Success reports whether the engine accepted the command.
	Success bool
	// Error is the engine's reason when Success is false.
	Error string
	// Data is the command's raw result: disposition for prompt, sessionId
	// and sessionFile for get_state, and absent (nil) for commands that
	// return nothing.
	Data json.RawMessage
}

// UIRequest is an extension dialog the engine is waiting on.
type UIRequest struct {
	// ID is the id to answer with, through ExtensionUIResponse.
	ID string
	// Method is one of select, confirm, input, or editor.
	Method string
	// Params is the whole request record as sent, type, id, and method
	// included, so a caller decodes only the fields its method uses.
	Params json.RawMessage
}

// Settled reports that Pi has no remaining automatic work for the turn.
type Settled struct {
	// Aborted is true when the turn ended because it was aborted.
	Aborted bool
}

// ExitError is how the child ended.
type ExitError struct {
	// Code is the exit status, or -1 when the child was killed by a signal.
	Code int
	// Stderr is the last stderrCap bytes of the child's stderr.
	Stderr string

	cause error
}

func (e *ExitError) Error() string {
	var status string
	if e.Code < 0 {
		status = "was killed before it could exit"
		if e.cause != nil {
			status = fmt.Sprintf("%s (%v)", status, e.cause)
		}
	} else {
		status = fmt.Sprintf("exited with code %d", e.Code)
	}
	message := "rpc child " + status
	if tail := bytes.TrimSpace([]byte(e.Stderr)); len(tail) > 0 {
		message += "\n" + string(tail)
	}
	return message
}

// Client is a running torus RPC child. It is safe for concurrent use.
type Client struct {
	cmd        *exec.Cmd
	stdin      *os.File
	stdout     *os.File
	stderrPipe *os.File
	stderrSink io.Writer
	logger     *slog.Logger

	commandTimeout time.Duration
	closeGrace     time.Duration
	stderrTail     *tailBuffer

	writeMu sync.Mutex // one whole command line per write

	mu      sync.Mutex
	pending map[string]*pendingCall
	nextID  int
	closed  bool       // Close was called; no further commands
	exit    *ExitError // set once the child has ended

	events  chan json.RawMessage
	dialogs chan UIRequest
	settled chan Settled
	done    chan *ExitError
	exited  chan struct{} // closed once done has its value

	readerDone chan struct{}
	stderrDone chan struct{}

	closeOnce sync.Once
	closeErr  error

	eventsDropped atomic.Int64 // records dropped since Events last accepted one
}

// Start launches the child and returns the client driving it. It fails only
// when the process cannot be started; it does not wait for any boot record.
// ctx guards the launch alone: a canceled ctx fails Start without spawning,
// and canceling it later has no effect on the returned client.
func Start(ctx context.Context, opts Options) (*Client, error) {
	if len(opts.Command) == 0 || opts.Command[0] == "" {
		return nil, errors.New("pirpc: Options.Command is empty")
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("pirpc: start: %w", err)
	}
	if opts.CommandTimeout <= 0 {
		opts.CommandTimeout = DefaultCommandTimeout
	}
	if opts.CloseGrace <= 0 {
		opts.CloseGrace = DefaultCloseGrace
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		return nil, fmt.Errorf("pirpc: stdin pipe: %w", err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		stdinR.Close()
		stdinW.Close()
		return nil, fmt.Errorf("pirpc: stdout pipe: %w", err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		stdinR.Close()
		stdinW.Close()
		stdoutR.Close()
		stdoutW.Close()
		return nil, fmt.Errorf("pirpc: stderr pipe: %w", err)
	}

	cmd := exec.Command(opts.Command[0], opts.Command[1:]...)
	cmd.Dir = opts.Dir
	cmd.Env = opts.Env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinR, stdoutW, stderrW
	osutil.ConfigureProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		stdinR.Close()
		stdinW.Close()
		stdoutR.Close()
		stdoutW.Close()
		stderrR.Close()
		stderrW.Close()
		return nil, fmt.Errorf("pirpc: start %s: %w", opts.Command[0], err)
	}
	// The child holds its own ends now. The parent's copies of the write
	// ends must go, or stdout and stderr would never reach EOF.
	stdinR.Close()
	stdoutW.Close()
	stderrW.Close()

	client := &Client{
		cmd:            cmd,
		stdin:          stdinW,
		stdout:         stdoutR,
		stderrPipe:     stderrR,
		stderrSink:     opts.Stderr,
		logger:         logger,
		commandTimeout: opts.CommandTimeout,
		closeGrace:     opts.CloseGrace,
		stderrTail:     newTailBuffer(stderrCap),
		pending:        make(map[string]*pendingCall),
		events:         make(chan json.RawMessage, eventBuffer),
		dialogs:        make(chan UIRequest, dialogBuffer),
		settled:        make(chan Settled, settledBuffer),
		done:           make(chan *ExitError, 1),
		exited:         make(chan struct{}),
		readerDone:     make(chan struct{}),
		stderrDone:     make(chan struct{}),
	}
	go client.readLoop()
	go client.copyStderr()
	go client.wait()
	return client, nil
}

// Events returns every record the client does not route elsewhere, in the
// order the child wrote them: session events, fire-and-forget UI records,
// and responses nobody is waiting for. The channel holds up to eventBuffer
// records; beyond that the reader drops records and logs a warning per
// overflow, so consume Events while a command is outstanding. The channel
// closes once the child's stdout has reached EOF, after every record was
// delivered.
func (c *Client) Events() <-chan json.RawMessage { return c.events }

// Dialogs returns the extension dialogs the engine is waiting on. Each one
// parks the engine until ExtensionUIResponse answers it, so a dialog left on
// the channel stalls the run that raised it (unless the request carried a
// timeout, which auto-resolves). The channel is buffered; a consumer that
// leaves more than dialogBuffer unanswered loses the overflow. It closes
// with Events.
func (c *Client) Dialogs() <-chan UIRequest { return c.dialogs }

// Settled reports each agent_settled record, the end of one turn. It is
// buffered so a settle that lands before the consumer waits is kept; check
// it while a prompt is outstanding. It closes with Events.
func (c *Client) Settled() <-chan Settled { return c.settled }

// Done returns how the child ended: one *ExitError when the process exits,
// on its own or because Close ended it, after which the channel closes. A
// receive before the end blocks until then; a receive after it yields nil.
// Every command still waiting fails at the same moment.
func (c *Client) Done() <-chan *ExitError { return c.done }

// Prompt sends a user prompt. The response means the engine accepted,
// queued, or handled it (Data carries the disposition), not that the model
// finished; watch Events and Settled for the run.
//
// The wait carries no command timeout, unlike every other command: the
// engine rejects a bad prompt synchronously, so an unanswered prompt is an
// extension-command handler still at work, and one can run for minutes
// before the engine answers handled. The wait ends with the engine's
// answer, the context, or the end of the child.
func (c *Client) Prompt(ctx context.Context, text string) (Response, error) {
	return c.callNoTimeout(ctx, "prompt", promptParams{Type: "prompt", Message: text})
}

// Abort aborts the current run and returns once the session is idle.
func (c *Client) Abort(ctx context.Context) (Response, error) {
	return c.call(ctx, "abort", commandParams{Type: "abort"})
}

// GetState returns the session state; Data carries sessionId and sessionFile.
func (c *Client) GetState(ctx context.Context) (Response, error) {
	return c.call(ctx, "get_state", commandParams{Type: "get_state"})
}

// ExtensionUIResponse answers the dialog with the given id. No response is
// expected, so nothing is waited for. The value is written as the answer's
// fields: a string or other non-object value becomes value (the choice for
// select, the text for input or editor), an object such as
// map[string]any{"confirmed": true} or map[string]any{"cancelled": true} is
// sent as is for confirm and for dismissing any dialog, and nil dismisses
// the dialog.
func (c *Client) ExtensionUIResponse(ctx context.Context, id string, value any) error {
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("extension_ui_response: %w", err)
	}
	idJSON, err := json.Marshal(id)
	if err != nil {
		return fmt.Errorf("extension_ui_response: %w", err)
	}
	envelope := append([]byte(`,"type":"extension_ui_response","id":`), idJSON...)
	envelope = append(envelope, '}')
	var line []byte
	switch {
	case value == nil:
		line = append([]byte(`{"cancelled":true`), envelope...)
	default:
		body, err := json.Marshal(value)
		if err != nil {
			return fmt.Errorf("extension_ui_response: %w", err)
		}
		if isJSONObject(body) {
			// The object comes first, so it cannot override the envelope.
			line = append([]byte("{"), bytes.TrimSpace(body)[1:]...)
			line = bytes.TrimSuffix(line, []byte("}"))
			line = append(line, envelope...)
		} else {
			line = append([]byte(`{"value":`), body...)
			line = append(line, envelope...)
		}
	}
	line = append(line, '\n')
	return c.write(ctx, "extension_ui_response", line)
}

// Close ends the child and releases its pipes. It closes stdin and waits up
// to CloseGrace for an orderly exit, then sends SIGTERM to the process group
// and waits CloseGrace again, then SIGKILLs the group. Calling Close more
// than once is harmless and returns the first call's result. The returned
// error joins the failures of Close's own steps; how the child ended is
// reported through Done.
func (c *Client) Close() error {
	c.closeOnce.Do(func() { c.closeErr = c.close() })
	return c.closeErr
}

type commandParams struct {
	Type string `json:"type"`
}

type promptParams struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

// pendingCall is one command waiting for its response. result takes the
// call's single outcome; it is buffered so neither the reader nor the exit
// path can block delivering it.
type pendingCall struct {
	command string
	result  chan callResult
}

type callResult struct {
	resp Response
	err  error
}

func (p *pendingCall) resolve(resp Response) {
	select {
	case p.result <- callResult{resp: resp}:
	default:
	}
}

func (p *pendingCall) fail(err error) {
	select {
	case p.result <- callResult{err: err}:
	default:
	}
}

// arrived reports a result that landed in the same instant as a deadline.
func arrived(call *pendingCall) (callResult, bool) {
	select {
	case result := <-call.result:
		return result, true
	default:
		return callResult{}, false
	}
}

// recordHead is the part of a record the routing needs.
type recordHead struct {
	Type    string
	ID      json.RawMessage
	Command string
	Success *bool
	Error   string
	Data    json.RawMessage
	Method  string
	Aborted bool
}

// parseHead reads the routing fields of one record. Each field is decoded on
// its own, so a field with an unexpected shape reads as absent instead of
// failing the record: the engine's record set grows, and a record the client
// does not recognize must still reach Events. The second result is false
// when the line is not a JSON object.
func parseHead(line []byte) (recordHead, bool) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(line, &fields); err != nil || fields == nil {
		return recordHead{}, false
	}
	var head recordHead
	_ = json.Unmarshal(fields["type"], &head.Type)
	head.ID = fields["id"]
	_ = json.Unmarshal(fields["command"], &head.Command)
	if raw, ok := fields["success"]; ok {
		head.Success = new(bool)
		if json.Unmarshal(raw, head.Success) != nil {
			head.Success = nil
		}
	}
	_ = json.Unmarshal(fields["error"], &head.Error)
	head.Data = fields["data"]
	_ = json.Unmarshal(fields["method"], &head.Method)
	_ = json.Unmarshal(fields["aborted"], &head.Aborted)
	return head, true
}

// call writes one command and waits for its response, the command timeout,
// or the end of the child, whichever comes first.
func (c *Client) call(ctx context.Context, name string, params any) (Response, error) {
	return c.callFor(ctx, name, params, c.commandTimeout)
}

// callNoTimeout is call without the command timeout: the wait for the
// response is bounded by the context and the end of the child alone. Only
// the prompt needs it — see Prompt for the asymmetry.
func (c *Client) callNoTimeout(ctx context.Context, name string, params any) (Response, error) {
	return c.callFor(ctx, name, params, 0)
}

// callFor is the body of both: a timeout above zero bounds the wait for the
// response, and a zero timeout leaves the wait to the context and the end of
// the child. The timeout bounds only the wait: the write itself completes
// when the child has drained its stdin or died, and Close ends it through
// the broken pipe.
func (c *Client) callFor(ctx context.Context, name string, params any, timeout time.Duration) (Response, error) {
	c.mu.Lock()
	if err := c.unavailableLocked(name); err != nil {
		c.mu.Unlock()
		return Response{}, err
	}
	c.nextID++
	id := fmt.Sprint(c.nextID)
	call := &pendingCall{command: name, result: make(chan callResult, 1)}
	c.pending[id] = call
	c.mu.Unlock()

	body, err := json.Marshal(params)
	if err != nil {
		c.forget(id)
		return Response{}, fmt.Errorf("%s: encode command: %w", name, err)
	}
	idJSON, _ := json.Marshal(id)
	line := append([]byte(`{"id":`), idJSON...)
	line = append(line, ',')
	line = append(line, body[1:]...) // the params object, minus its opening brace
	line = append(line, '\n')

	if err := c.write(ctx, name, line); err != nil {
		c.forget(id)
		return Response{}, err
	}

	// A nil channel never becomes ready, so a zero timeout leaves the wait
	// to the answer, the context, and the child.
	var timerC <-chan time.Time
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		defer timer.Stop()
		timerC = timer.C
	}
	select {
	case result := <-call.result:
		return result.resp, result.err
	case <-ctx.Done():
		if result, ok := arrived(call); ok {
			return result.resp, result.err
		}
		c.forget(id)
		return Response{}, fmt.Errorf("%s: %w", name, ctx.Err())
	case <-timerC:
		if result, ok := arrived(call); ok {
			return result.resp, result.err
		}
		c.forget(id)
		return Response{}, fmt.Errorf("%s: no response within %s", name, timeout)
	}
}

func (c *Client) write(ctx context.Context, name string, line []byte) error {
	c.mu.Lock()
	err := c.unavailableLocked(name)
	c.mu.Unlock()
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if _, err := c.stdin.Write(line); err != nil {
		return fmt.Errorf("%s: write command: %w", name, err)
	}
	return nil
}

// unavailableLocked reports why a command cannot be sent, if it cannot.
// c.mu must be held.
func (c *Client) unavailableLocked(name string) error {
	switch {
	case c.exit != nil:
		return fmt.Errorf("%s: %w", name, c.exit)
	case c.closed:
		return fmt.Errorf("%s: rpc client is closed", name)
	}
	return nil
}

// forget drops a pending call nobody waits for, so a late response is
// treated as an event instead.
func (c *Client) forget(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *Client) takePending(key string) *pendingCall {
	if key == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	call := c.pending[key]
	delete(c.pending, key)
	return call
}

// idKey normalizes a response id into the key pending calls are stored
// under. Commands are sent with decimal string ids; a child that answers
// with the same number unquoted still correlates.
func idKey(raw json.RawMessage) string {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return ""
	}
	if raw[0] == '"' {
		var text string
		if json.Unmarshal(raw, &text) == nil {
			return text
		}
	}
	return string(raw)
}

func isDialogMethod(method string) bool {
	switch method {
	case "select", "confirm", "input", "editor":
		return true
	}
	return false
}

func isJSONObject(body []byte) bool {
	body = bytes.TrimSpace(body)
	return len(body) >= 2 && body[0] == '{' && body[len(body)-1] == '}'
}

func (c *Client) readLoop() {
	defer close(c.readerDone)
	scanner := newLineScanner(c.stdout, func(dropped int) {
		c.logger.Warn("rpc line exceeded the cap; dropped its front", "dropped_bytes", dropped, "cap_bytes", lineCap)
	})
	for scanner.Scan() {
		c.handleLine(scanner.Bytes())
	}
	if err := scanner.Err(); err != nil {
		c.logger.Debug("rpc stdout reader stopped", "error", err)
	}
	// Only this goroutine sends on the record channels, so closing them
	// here cannot race a send.
	close(c.events)
	close(c.settled)
	close(c.dialogs)
}

// handleLine routes one line. It never blocks: a full channel drops the
// record and logs it.
func (c *Client) handleLine(line []byte) {
	if len(bytes.TrimSpace(line)) == 0 {
		return
	}
	head, ok := parseHead(line)
	if !ok {
		c.logger.Debug("rpc record is not a JSON object; ignored", "line", string(line))
		return
	}
	switch head.Type {
	case "response":
		if call := c.takePending(idKey(head.ID)); call != nil {
			call.resolve(Response{
				Success: head.Success != nil && *head.Success,
				Error:   head.Error,
				Data:    head.Data,
			})
			return
		}
		c.logger.Debug("rpc response without a pending command", "command", head.Command, "id", idKey(head.ID), "error", head.Error)
	case "agent_settled":
		select {
		case c.settled <- Settled{Aborted: head.Aborted}:
		default:
			c.logger.Warn("rpc settled channel full; record dropped", "aborted", head.Aborted)
		}
	case "extension_ui_request":
		if isDialogMethod(head.Method) {
			select {
			case c.dialogs <- UIRequest{ID: idKey(head.ID), Method: head.Method, Params: json.RawMessage(bytes.Clone(line))}:
			default:
				c.logger.Warn("rpc dialog channel full; request dropped", "method", head.Method, "id", idKey(head.ID))
			}
			return
		}
		c.logger.Debug("rpc fire-and-forget ui record", "method", head.Method, "id", idKey(head.ID))
	default:
		c.logger.Debug("rpc event", "type", head.Type)
	}
	select {
	case c.events <- json.RawMessage(bytes.Clone(line)):
		if dropped := c.eventsDropped.Swap(0); dropped > 0 {
			c.logger.Debug("rpc events channel accepted a record again", "previously_dropped", dropped)
		}
	default:
		// One warning per overflow burst, not one per record.
		if c.eventsDropped.Add(1) == 1 {
			c.logger.Warn("rpc events channel full; dropping records until they are consumed", "next_type", head.Type)
		}
	}
}

func (c *Client) copyStderr() {
	defer close(c.stderrDone)
	buf := make([]byte, 32*1024)
	sink := c.stderrSink
	for {
		n, err := c.stderrPipe.Read(buf)
		if n > 0 {
			c.stderrTail.Write(buf[:n])
			if sink != nil {
				if _, sinkErr := sink.Write(buf[:n]); sinkErr != nil {
					c.logger.Warn("rpc stderr forwarding stopped", "error", sinkErr)
					sink = nil
				}
			}
		}
		if err != nil {
			return
		}
	}
}

// wait reaps the child once both pipes are drained, fails the pending
// commands, and publishes the exit. It is the only caller of cmd.Wait.
func (c *Client) wait() {
	<-c.readerDone
	<-c.stderrDone
	waitErr := c.cmd.Wait()
	exit := &ExitError{Code: -1, Stderr: c.stderrTail.String(), cause: waitErr}
	var exitErr *exec.ExitError
	if waitErr == nil {
		exit.Code = 0
	} else if errors.As(waitErr, &exitErr) {
		exit.Code = exitErr.ExitCode()
	}
	c.stdout.Close()
	c.stderrPipe.Close()

	c.mu.Lock()
	c.exit = exit
	pending := make([]*pendingCall, 0, len(c.pending))
	for id, call := range c.pending {
		pending = append(pending, call)
		delete(c.pending, id)
	}
	c.mu.Unlock()
	c.stdin.Close()
	for _, call := range pending {
		call.fail(fmt.Errorf("%s: %w", call.command, exit))
	}
	c.done <- exit
	close(c.done)
	close(c.exited)
}

func (c *Client) close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	c.mu.Unlock()

	var errs []error
	if err := c.stdin.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
		errs = append(errs, fmt.Errorf("close stdin: %w", err))
	}
	if c.waitDone(c.closeGrace) {
		return errors.Join(errs...)
	}
	if err := signalGroup(osutil.TerminateProcessGroup, c.cmd.Process); err != nil {
		errs = append(errs, fmt.Errorf("SIGTERM: %w", err))
	}
	if c.waitDone(c.closeGrace) {
		return errors.Join(errs...)
	}
	if err := signalGroup(osutil.KillProcessGroup, c.cmd.Process); err != nil {
		errs = append(errs, fmt.Errorf("SIGKILL: %w", err))
	}
	if !c.waitDone(c.closeGrace) {
		errs = append(errs, errors.New("rpc child did not exit after SIGKILL"))
		// Unblock the readers so their goroutines end.
		c.stdout.Close()
		c.stderrPipe.Close()
		return errors.Join(errs...)
	}
	<-c.readerDone
	<-c.stderrDone
	return errors.Join(errs...)
}

func (c *Client) waitDone(d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-c.exited:
		return true
	case <-timer.C:
		return false
	}
}

// signalGroup delivers one group signal, ignoring the errors that only mean
// the group is already gone.
func signalGroup(signal func(*os.Process) error, process *os.Process) error {
	err := signal(process)
	if err == nil || errors.Is(err, os.ErrProcessDone) || errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

// tailBuffer keeps the last limit bytes written to it. A crash reason sits
// at the end of the harness log, so the tail is what an ExitError reports.
type tailBuffer struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func newTailBuffer(limit int) *tailBuffer {
	return &tailBuffer{limit: limit}
}

func (t *tailBuffer) Write(data []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(data) >= t.limit {
		t.buf = append(t.buf[:0], data[len(data)-t.limit:]...)
		return len(data), nil
	}
	if excess := len(t.buf) + len(data) - t.limit; excess > 0 {
		copy(t.buf, t.buf[excess:])
		t.buf = t.buf[:len(t.buf)-excess]
	}
	t.buf = append(t.buf, data...)
	return len(data), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}
