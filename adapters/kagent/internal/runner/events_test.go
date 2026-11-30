package runner

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/kagent-dev/kagent/go/harness/runtime"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/pirpc"
)

var discard = slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))

// feed hands each line to a fresh translator as the record loop would.
func feed(t *testing.T, model *config.Model, lines ...string) (*translator, *recordingSink) {
	t.Helper()
	state := newTranslator(model)
	sink := &recordingSink{}
	for _, line := range lines {
		if err := state.record(json.RawMessage(line), sink, discard); err != nil {
			t.Fatalf("record(%s): %v", line, err)
		}
	}
	return state, sink
}

func TestTranslatorTurnRecords(t *testing.T) {
	state, sink := feed(t, nil, fixtureLines(t, "turn.jsonl")...)
	want := []string{"TextDelta", "TextDelta", "ToolCall", "ToolResult", "ModelCall"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	if state.open.active || len(state.tools) != 0 || state.failure() != nil || state.records != 9 {
		t.Errorf("state after the turn = open %+v, tools %v, failure %v, records %d", state.open, state.tools, state.failure(), state.records)
	}
}

func TestTranslatorModelCallFields(t *testing.T) {
	lines := fixtureLines(t, "turn.jsonl")
	_, sink := feed(t, nil, lines...)
	call := sink.of("ModelCall")[0].model
	if call.Provider != "zai" || call.RequestModel != "glm-5.4" || call.ResponseModel != "glm-5.4" {
		t.Errorf("models = %s/%s/%s, want the start and end messages' models", call.Provider, call.RequestModel, call.ResponseModel)
	}
	if call.InputTokens != 1200 || call.OutputTokens != 31 || call.CacheReadTokens != 0 || call.CacheWriteTokens != 0 || call.StopReason != "toolUse" {
		t.Errorf("usage = %#v", call)
	}

	declared := &config.Model{Provider: "kagent-openai", ID: "glm-5.3", API: "openai-completions", BaseURL: "https://api.openai.com/v1"}
	_, sink = feed(t, declared, lines...)
	call = sink.of("ModelCall")[0].model
	if call.Provider != "zai" || call.RequestModel != "kagent-openai/glm-5.3" || call.ResponseModel != "glm-5.4" {
		t.Errorf("with a declared model = %#v, want the declaration as the request model", call)
	}

	_, sink = feed(t, declared, `{"type":"message_start","message":{"role":"assistant","model":"glm-5.3"}}`,
		`{"type":"message_end","message":{"role":"assistant","model":"glm-5.3","usage":{"input":10,"output":2,"cacheRead":5,"cacheWrite":3,"reasoning":1},"stopReason":"stop"}}`)
	call = sink.of("ModelCall")[0].model
	if call.Provider != "kagent-openai" || call.RequestModel != "kagent-openai/glm-5.3" || call.InputTokens != 18 || call.ReasoningOutputTokens != 1 {
		t.Errorf("call without a provider = %#v, want the declared provider and cached tokens counted in the input", call)
	}

	_, sink = feed(t, nil, `{"type":"message_end","message":{"role":"assistant","provider":"p","model":"m","usage":{"input":1,"output":1},"stopReason":"stop"}}`)
	call = sink.of("ModelCall")[0].model
	if call.Start != call.End || call.InputTokens != 1 {
		t.Errorf("call without a start = %#v, want a zero-length call", call)
	}
}

func TestTranslatorNonAssistantMessagesAreIgnored(t *testing.T) {
	_, sink := feed(t, nil,
		`{"type":"message_start","message":{"role":"user","content":"hi"}}`,
		`{"type":"message_end","message":{"role":"user","content":"hi"}}`,
		`{"type":"agent_start"}`, `{"type":"turn_start"}`, `{"type":"tool_execution_start","toolCallId":"c","toolName":"read","args":{}}`,
		`{"type":"auto_retry_end","success":true,"attempt":2}`,
		`{"type":"extension_ui_request","id":"u","method":"setStatus","statusKey":"pi-lsp"}`)
	if len(sink.events) != 0 {
		t.Errorf("sink = %v, want nothing translated", sink.kinds())
	}
}

func TestTranslatorMalformedAndUnknownRecords(t *testing.T) {
	var logs bytes.Buffer
	state := newTranslator(nil)
	sink := &recordingSink{}
	logger := slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	for _, line := range []string{`not json`, `{"type":"message_update","usage":"latest"}`, `{"type":"message_update","assistantMessageEvent":{"type":"hover_card"}}`} {
		if err := state.record(json.RawMessage(line), sink, logger); err != nil {
			t.Errorf("record(%s) error = %v", line, err)
		}
	}
	if len(sink.events) != 0 || state.records != 3 {
		t.Errorf("sink = %v, records = %d; want the three records counted and nothing translated", sink.kinds(), state.records)
	}
	if !strings.Contains(logs.String(), "does not decode") {
		t.Errorf("logs = %s, want the malformed record logged at debug", logs.String())
	}
	err := state.record(json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","toolCall":{"id":"c","name":"read","arguments":{"a":1}}}}`), sink, logger)
	if err != nil {
		t.Fatal(err)
	}
	err = state.record(json.RawMessage(`{"type":"message_start","message":"assistant"}`), sink, logger)
	if err == nil || !strings.Contains(err.Error(), "decode torus message_start") {
		t.Errorf("record() error = %v, want a decode defect", err)
	}
}

func TestTranslatorArgumentShapes(t *testing.T) {
	for _, test := range []struct {
		name, arguments, want string
	}{
		{name: "object", arguments: `"arguments":{"path":"README.md"}`, want: `{"path":"README.md"}`},
		{name: "serialized object", arguments: `"arguments":"{\"path\":\"a b\"}"`, want: `{"path":"a b"}`},
		{name: "string", arguments: `"arguments":"ls -la"`, want: `{"value":"ls -la"}`},
		{name: "absent", arguments: ``, want: `{}`},
		{name: "null", arguments: `"arguments":null`, want: `{}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			line := `{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","toolCall":{"id":"c","name":"read"`
			if test.arguments != "" {
				line += "," + test.arguments
			}
			line += `}}}`
			_, sink := feed(t, nil, line)
			calls := sink.of("ToolCall")
			if len(calls) != 1 {
				t.Fatalf("ToolCall events = %d, want 1", len(calls))
			}
			encoded, _ := json.Marshal(calls[0].call.Arguments)
			if string(encoded) != test.want {
				t.Errorf("Arguments = %s, want %s", encoded, test.want)
			}
		})
	}
}

func TestTranslatorFinishEmitsEachOpenThingOnce(t *testing.T) {
	state, sink := feed(t, nil, fixtureLines(t, "unfinished-tool.jsonl")...)
	if err := state.finish(sink, endSettled); err != nil {
		t.Fatal(err)
	}
	if err := state.finish(sink, endCanceled); err != nil {
		t.Fatal(err)
	}
	want := []string{"TextDelta", "ToolCall", "ModelCall", "ToolResult"}
	if got := sink.kinds(); !slices.Equal(got, want) {
		t.Fatalf("sink = %v, want %v", got, want)
	}
	result := sink.of("ToolResult")[0].result
	if result.ID != "call_3" || result.Name != "sleep" || !result.IsError || result.Status != runtime.ToolUnfinished {
		t.Errorf("placeholder = %#v", result)
	}
	model := sink.of("ModelCall")[0].model
	if !model.UsagePartial || model.Canceled || model.StopReason != "" {
		t.Errorf("partial call on a plain settle = %#v", model)
	}

	state, sink = feed(t, nil, `{"type":"message_start","message":{"role":"assistant","provider":"p","model":"m"}}`)
	if err := state.finish(sink, endCrashed); err != nil {
		t.Fatal(err)
	}
	if model := sink.of("ModelCall")[0].model; model.StopReason != "error" || model.Canceled || !model.UsagePartial {
		t.Errorf("partial call on a crash = %#v", model)
	}
}

func TestFailureMessagesStayPublishable(t *testing.T) {
	long := strings.Repeat("é", 600)
	failure := newFailure("torus exited with code 2\n%s", long)
	if len(failure.Message) > failureLimit || !strings.HasSuffix(failure.Message, "…") || !utf8.ValidString(failure.Message) || !strings.HasPrefix(failure.Message, "torus exited with code 2") {
		t.Errorf("long failure = %d bytes, valid %v, prefix %q", len(failure.Message), utf8.ValidString(failure.Message), failure.Message[:24])
	}
	if failure := newFailure("  torus stopped  \xff "); failure.Message != "torus stopped  \uFFFD" {
		t.Errorf("failure = %q, want trimmed and valid UTF-8", failure.Message)
	}
	if failure := newFailure("%s", ""); failure.Message != "torus reported a failure without a reason" {
		t.Errorf("empty failure = %q, want the fixed text", failure.Message)
	}
	killed := newExitFailure(&pirpc.ExitError{Code: -1, Stderr: "  boom\n"})
	if killed.Message != "torus was killed before the turn settled\nboom" {
		t.Errorf("killed = %q", killed.Message)
	}
	if bare := newExitFailure(&pirpc.ExitError{Code: 2}); bare.Message != "torus exited with code 2 before the turn settled" {
		t.Errorf("bare = %q", bare.Message)
	}
	stderr := strings.Repeat("x", 1000) + "\nError: the reason"
	cut := newExitFailure(&pirpc.ExitError{Code: 7, Stderr: stderr})
	if len(cut.Message) > failureLimit || !strings.HasPrefix(cut.Message, "torus exited with code 7 before the turn settled\n…") || !strings.HasSuffix(cut.Message, "\nError: the reason") {
		t.Errorf("cut = %d bytes, head %q, tail %q; want the code and the end of stderr", len(cut.Message), cut.Message[:52], cut.Message[len(cut.Message)-20:])
	}
}

func TestTranslatorRetryFailure(t *testing.T) {
	state, _ := feed(t, nil, `{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"529 overloaded"}`,
		`{"type":"auto_retry_end","success":true,"attempt":2}`)
	if failure := state.failure(); failure == nil || failure.Message != "529 overloaded" {
		t.Errorf("failure = %#v, want the final error", failure)
	}
	state, _ = feed(t, nil, `{"type":"auto_retry_end","success":false,"attempt":3}`)
	if failure := state.failure(); failure == nil || failure.Message != retryFailure {
		t.Errorf("failure = %#v, want the fixed text for an unnamed error", failure)
	}
	state, _ = feed(t, nil, `{"type":"auto_retry_end","success":true,"attempt":2}`)
	if failure := state.failure(); failure != nil {
		t.Errorf("failure = %#v, want none after a successful retry", failure)
	}
}

// A call the engine does not retry ends the turn by itself: the failed
// message is the failure, and a later message decides whether it stays one.
func TestTranslatorProviderError(t *testing.T) {
	const failed = `{"type":"message_end","message":{"role":"assistant","provider":"p","model":"m","stopReason":"error","errorMessage":"401 Unauthorized: invalid API key"}}`
	state, sink := feed(t, nil,
		`{"type":"message_start","message":{"role":"assistant","provider":"p","model":"m","stopReason":"error","errorMessage":"401 Unauthorized: invalid API key"}}`,
		failed, `{"type":"agent_end","willRetry":false}`, `{"type":"agent_settled","aborted":false}`)
	if failure := state.failure(); failure == nil || failure.Message != "401 Unauthorized: invalid API key" {
		t.Errorf("failure = %#v, want the message's error", failure)
	}
	if calls := sink.of("ModelCall"); len(calls) != 1 || calls[0].model.StopReason != "error" {
		t.Errorf("ModelCall = %#v, want the failed call published", calls)
	}

	state, _ = feed(t, nil, `{"type":"message_end","message":{"role":"assistant","stopReason":"error"}}`)
	if failure := state.failure(); failure == nil || failure.Message != "torus reported a failure without a reason" {
		t.Errorf("failure = %#v, want the fixed text for an unnamed error", failure)
	}

	state, sink = feed(t, nil, failed,
		`{"type":"message_start","message":{"role":"assistant","provider":"p","model":"m"}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}`,
		`{"type":"message_end","message":{"role":"assistant","provider":"p","model":"m","stopReason":"stop"}}`)
	if failure := state.failure(); failure != nil {
		t.Errorf("failure = %#v, want none once a later message succeeded", failure)
	}
	if calls := sink.of("ModelCall"); len(calls) != 2 || calls[0].model.StopReason != "error" || calls[1].model.StopReason != "stop" {
		t.Errorf("ModelCall = %#v, want the failed call kept before the successful one", calls)
	}

	const gaveUp = `{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"529 overloaded after 3 attempts"}`
	state, _ = feed(t, nil, failed, gaveUp)
	if failure := state.failure(); failure == nil || failure.Message != "529 overloaded after 3 attempts" {
		t.Errorf("failure = %#v, want the retry's final error as the later record", failure)
	}
	state, _ = feed(t, nil, gaveUp, failed)
	if failure := state.failure(); failure == nil || failure.Message != "401 Unauthorized: invalid API key" {
		t.Errorf("failure = %#v, want the message's error as the later record", failure)
	}
	state, _ = feed(t, nil, gaveUp, `{"type":"message_end","message":{"role":"assistant","stopReason":"error"}}`)
	if failure := state.failure(); failure == nil || failure.Message != "529 overloaded after 3 attempts" {
		t.Errorf("failure = %#v, want the final error kept for a message that names none", failure)
	}
}
