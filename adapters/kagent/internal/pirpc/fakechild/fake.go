// Package fakechild is a scriptable stand-in for torus in RPC mode, used by
// this module's tests. It is a normal package rather than a _test.go file so
// every test binary that needs a fake engine reuses it by re-executing its
// own test binary:
//
//	func TestMain(m *testing.M) {
//		if os.Getenv("PIRPC_FAKE_CHILD") != "" {
//			fakechild.Main(os.Args[1:])
//			os.Exit(0)
//		}
//		os.Exit(m.Run())
//	}
//
// A test then starts the client with Command set to []string{exe, scriptPath}
// and PIRPC_FAKE_CHILD=1 in Env, where exe is os.Executable() and scriptPath
// names the script file. Main never returns; it exits with the code the
// script asks for, or 0 once stdin closes.
//
// Like the engine, the fake reads one JSON command per line and answers with
// a response record that repeats the command's id. It ignores SIGTERM and
// outlives stdin only when the script says so.
//
// # Script
//
// The script is a JSON object:
//
//	{
//	  "crlf": false,             // end stdout lines with CRLF
//	  "ignoreSigterm": false,    // survive SIGTERM
//	  "ignoreStdinEOF": false,   // keep running after stdin closes
//	  "echoCommands": false,     // emit each command read, see below
//	  "announceArgv": false,     // announce the child's argv first, see below
//	  "steps": [ ... ],          // run in order before serving stdin
//	  "answers": { ... }         // what to do with each command type
//	}
//
// A step is an object with one of these shapes, where the optional delays are
// in milliseconds:
//
//	{"line": "<raw json>"}                     write one stdout line
//	{"line": "...", "delayMs": 20}             after a pause
//	{"emit": "records.jsonl", "lineDelayMs": 5} replay a file, a pause per line
//	{"sleepMs": 100}                           pause
//	{"dialog": {"method": "select", ...}}      raise a dialog and wait for its
//	                                           extension_ui_response
//	{"dialog": {...}, "dialogTimeoutMs": 500}  give up waiting after that long
//	{"writeStderr": "text", "repeat": 10}      write to stderr, repeated
//	{"announcePid": true}                      emit {"type":"fake_pid","pid":N}
//	{"exit": 7, "stderr": "why"}               write stderr, then exit
//
// A dialog is given the id "dlg-1", "dlg-2", and so on. Its request record
// is the dialog object plus type "extension_ui_request" and that id. Once the
// matching extension_ui_response arrives, the fake writes
// {"type":"fake_dialog_answer","id":"dlg-N","answer":<the response>} as an
// event; on timeout, answer is null.
//
// With announceArgv on, the first stdout record is
// {"type":"fake_argv","argv":[...]} with the child's own argv, and the same
// line is appended to <script>.argv, one per launch. The runner drops every
// record it does not translate, so a test that drives it through the runner
// reads the file.
//
// An answer is keyed by command type:
//
//	{"data": {"sessionId": "s-1"}}            success with that data
//	{"data": {...}, "delayMs": 150}           after a pause
//	{"data": {}, "emit": "tail.jsonl"}        answer, then replay a file as a
//	                                           step's emit does; lineDelayMs
//	                                           pauses between its lines
//	{"success": false, "error": "no model"}   failure
//	{"ignore": true}                          never answered
//	{"exit": 3, "stderr": "boom"}             write stderr and exit unanswered
//
// With echoCommands on, every command line read is first written back as
// {"type":"fake_command","line":<the command object>}, which is how a test
// pins what the client put on the wire.
//
// A command type without an answer gets the engine's own refusal,
// {"type":"response","command":"<type>","success":false,"error":"Unknown
// command: <type>"}. Unknown keys in a script are a load error, so a typo in
// a test fails loudly with exit status 2.
package fakechild

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Main runs the script named by args[0]. It never returns.
func Main(args []string) {
	if len(args) != 1 {
		fail(fmt.Errorf("usage: fakechild <script.json>"))
	}
	script, err := loadScript(args[0])
	if err != nil {
		fail(err)
	}
	fake := newFake(script)
	if script.AnnounceArgv {
		fake.announceArgv(args[0])
	}
	fake.run()
}

// Script is the whole script file.
type Script struct {
	CRLF           bool            `json:"crlf"`
	IgnoreSigterm  bool            `json:"ignoreSigterm"`
	IgnoreStdinEOF bool            `json:"ignoreStdinEOF"`
	EchoCommands   bool            `json:"echoCommands"`
	AnnounceArgv   bool            `json:"announceArgv"`
	Steps          []Step          `json:"steps"`
	Answers        map[string]Rule `json:"answers"`
}

// Step is one directive run before the fake serves stdin.
type Step struct {
	Line            string          `json:"line"`
	DelayMs         int             `json:"delayMs"`
	Emit            string          `json:"emit"`
	LineDelayMs     int             `json:"lineDelayMs"`
	SleepMs         int             `json:"sleepMs"`
	Dialog          json.RawMessage `json:"dialog"`
	DialogTimeoutMs int             `json:"dialogTimeoutMs"`
	WriteStderr     string          `json:"writeStderr"`
	Repeat          int             `json:"repeat"`
	AnnouncePid     bool            `json:"announcePid"`
	Exit            *int            `json:"exit"`
	Stderr          string          `json:"stderr"`
}

// Rule is what the fake does with one command type. Emit replays a record
// file to stdout once the command is answered, like a Step's emit, with
// LineDelayMs as its pause between lines.
type Rule struct {
	Data        json.RawMessage `json:"data"`
	DelayMs     int             `json:"delayMs"`
	Emit        string          `json:"emit"`
	LineDelayMs int             `json:"lineDelayMs"`
	Success     *bool           `json:"success"`
	Error       string          `json:"error"`
	Ignore      bool            `json:"ignore"`
	Exit        *int            `json:"exit"`
	Stderr      string          `json:"stderr"`
}

func loadScript(path string) (*Script, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var script Script
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&script); err != nil {
		return nil, fmt.Errorf("fakechild: script %s: %w", path, err)
	}
	return &script, nil
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(2)
}

type fake struct {
	script   *Script
	out      stdout
	ui       chan []byte // extension_ui_response lines from stdin
	stdinEOF chan struct{}
	dialogs  int
}

func newFake(script *Script) *fake {
	return &fake{
		script:   script,
		out:      stdout{crlf: script.CRLF},
		ui:       make(chan []byte, 16),
		stdinEOF: make(chan struct{}),
	}
}

func (f *fake) run() {
	if f.script.IgnoreSigterm {
		signal.Ignore(syscall.SIGTERM)
	}
	go f.serveStdin()
	for _, step := range f.script.Steps {
		if step.Exit != nil {
			if step.Stderr != "" {
				os.Stderr.WriteString(step.Stderr)
			}
			os.Exit(*step.Exit)
		}
		f.runStep(step)
	}
	if !f.script.IgnoreStdinEOF {
		<-f.stdinEOF
		os.Exit(0)
	}
	// Nothing is left to do and stdin is closed; a timer keeps the runtime
	// from calling this a deadlock while the fake waits for a signal.
	for {
		time.Sleep(time.Hour)
	}
}

func (f *fake) runStep(step Step) {
	sleepMs(step.DelayMs)
	sleepMs(step.SleepMs)
	switch {
	case step.Line != "":
		f.out.writeLine(step.Line)
	case step.Emit != "":
		f.emitFile(step.Emit, step.LineDelayMs)
	case step.Dialog != nil:
		f.raiseDialog(step.Dialog, step.DialogTimeoutMs)
	case step.WriteStderr != "":
		for i := max(step.Repeat, 1); i > 0; i-- {
			os.Stderr.WriteString(step.WriteStderr)
		}
	case step.AnnouncePid:
		f.out.writeLine(fmt.Sprintf(`{"type":"fake_pid","pid":%d}`, os.Getpid()))
	}
}

func sleepMs(ms int) {
	if ms > 0 {
		time.Sleep(time.Duration(ms) * time.Millisecond)
	}
}

// announceArgv writes the child's argv as the first stdout record and
// appends the same line next to the script, so a test that cannot read the
// child's stdout still sees how it was launched.
func (f *fake) announceArgv(scriptPath string) {
	encoded, err := json.Marshal(struct {
		Type string   `json:"type"`
		Argv []string `json:"argv"`
	}{"fake_argv", os.Args})
	if err != nil {
		fail(err)
	}
	f.out.writeLine(string(encoded))
	log, err := os.OpenFile(scriptPath+".argv", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		fail(err)
	}
	defer log.Close()
	if _, err := log.Write(append(encoded, '\n')); err != nil {
		fail(err)
	}
}

func (f *fake) emitFile(path string, lineDelayMs int) {
	data, err := os.ReadFile(path)
	if err != nil {
		fail(err)
	}
	for _, line := range strings.Split(string(data), "\n") {
		if line == "" {
			continue
		}
		f.out.writeLine(line)
		sleepMs(lineDelayMs)
	}
}

// raiseDialog writes the request, waits for the response with its id, then
// reports that response as an event.
func (f *fake) raiseDialog(fields json.RawMessage, timeoutMs int) {
	f.dialogs++
	id := fmt.Sprintf("dlg-%d", f.dialogs)
	var request map[string]any
	if err := json.Unmarshal(fields, &request); err != nil {
		fail(fmt.Errorf("fakechild: dialog step: %w", err))
	}
	request["type"] = "extension_ui_request"
	request["id"] = id
	encoded, err := json.Marshal(request)
	if err != nil {
		fail(err)
	}
	f.out.writeLine(string(encoded))

	var deadline <-chan time.Time
	if timeoutMs > 0 {
		timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
		defer timer.Stop()
		deadline = timer.C
	}
	var answer json.RawMessage
	for answer == nil {
		select {
		case line := <-f.ui:
			var response struct {
				ID json.RawMessage `json:"id"`
			}
			if json.Unmarshal(line, &response) == nil && idKey(response.ID) == id {
				answer = line
			}
		case <-deadline:
			f.out.writeLine(fmt.Sprintf(`{"type":"fake_dialog_answer","id":%q,"answer":null}`, id))
			return
		}
	}
	f.out.writeLine(fmt.Sprintf(`{"type":"fake_dialog_answer","id":%q,"answer":%s}`, id, answer))
}

func idKey(raw json.RawMessage) string {
	return strings.Trim(string(bytes.TrimSpace(raw)), `"`)
}

func (f *fake) serveStdin() {
	defer close(f.stdinEOF)
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 8<<20)
	for scanner.Scan() {
		f.handleLine(bytes.Clone(scanner.Bytes()))
	}
}

func (f *fake) handleLine(line []byte) {
	var command struct {
		Type string          `json:"type"`
		ID   json.RawMessage `json:"id"`
	}
	if err := json.Unmarshal(line, &command); err != nil {
		f.respond(command.ID, "", nil, fmt.Errorf("Failed to parse command: %v", err))
		return
	}
	if command.Type == "extension_ui_response" {
		select {
		case f.ui <- line:
		default:
		}
		return
	}
	if f.script.EchoCommands {
		f.out.writeLine(`{"type":"fake_command","line":` + string(line) + `}`)
	}
	rule, known := f.script.Answers[command.Type]
	switch {
	case !known && command.Type == "":
		f.respond(command.ID, "", nil, errors.New("Unknown command: undefined"))
	case !known:
		f.respond(command.ID, command.Type, nil, fmt.Errorf("Unknown command: %s", command.Type))
	case rule.Ignore:
	case rule.Exit != nil:
		if rule.Stderr != "" {
			os.Stderr.WriteString(rule.Stderr)
		}
		os.Exit(*rule.Exit)
	case rule.DelayMs > 0:
		go func() {
			sleepMs(rule.DelayMs)
			f.answer(command.ID, command.Type, rule)
		}()
	default:
		f.answer(command.ID, command.Type, rule)
	}
}

func (f *fake) answer(id json.RawMessage, command string, rule Rule) {
	if rule.Success != nil && !*rule.Success {
		message := rule.Error
		if message == "" {
			message = fmt.Sprintf("fake child: %s failed", command)
		}
		f.respond(id, command, nil, errors.New(message))
	} else {
		f.respond(id, command, rule.Data, nil)
	}
	if rule.Emit != "" {
		f.emitFile(rule.Emit, rule.LineDelayMs)
	}
}

func (f *fake) respond(id json.RawMessage, command string, data json.RawMessage, err error) {
	type response struct {
		ID      json.RawMessage `json:"id,omitempty"`
		Type    string          `json:"type"`
		Command string          `json:"command,omitempty"`
		Success bool            `json:"success"`
		Error   string          `json:"error,omitempty"`
		Data    json.RawMessage `json:"data,omitempty"`
	}
	out := response{ID: id, Type: "response", Command: command, Data: data}
	if err != nil {
		out.Error = err.Error()
	} else {
		out.Success = true
	}
	encoded, marshalErr := json.Marshal(out)
	if marshalErr != nil {
		fail(marshalErr)
	}
	f.out.writeLine(string(encoded))
}

// stdout writes whole lines, serialized across goroutines.
type stdout struct {
	mu   sync.Mutex
	crlf bool
}

func (s *stdout) writeLine(line string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.crlf {
		os.Stdout.WriteString(strings.TrimSuffix(line, "\n") + "\r\n")
	} else {
		os.Stdout.WriteString(strings.TrimSuffix(line, "\n") + "\n")
	}
}
