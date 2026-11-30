package runner

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/kagent-dev/kagent/go/harness/runtime"
	"github.com/kagent-dev/kagent/go/pkg/tracing"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
)

// unfinishedToolResult stands in for a tool result the turn ended without.
const unfinishedToolResult = "torus turn ended before this tool returned a result"

// retryFailure is the failure of a turn whose last automatic retry gave up
// without naming an error.
const retryFailure = "torus stopped retrying the model call"

// translator turns the engine's session records into kagent runtime events.
// It holds what one turn has open: the assistant message being streamed and
// the tool calls whose results have not arrived. The records of one turn are
// fed to it in wire order and the sink is called from the same goroutine.
type translator struct {
	// model is the model kagent's agent declaration selects; nil when the
	// agent declares none and the engine picks its own.
	model *config.Model
	now   func() time.Time

	// open is the assistant message that started and has not ended.
	open openMessage
	// tools names each tool call without a result, in call order.
	tools map[string]string
	order []string
	// failed is the failure the records have named so far: the reason of an
	// auto_retry_end that gave up, or the error an assistant message stopped
	// with. The engine does not retry every failed call (a rejected key, a
	// missing model, retries switched off), so the message itself is a turn's
	// reason as much as the retry's end is. A later assistant message decides
	// otherwise: one that stopped with an error records its own reason, one
	// that stopped for any other reason clears it, so a call that failed once
	// and then succeeded is no failure.
	failed *runtime.Failure
	// records counts the records read so far.
	records int
}

// openMessage is an assistant message between its message_start and
// message_end. usage is the latest cumulative usage the engine reported for
// it, which is all a call cut short can account for.
type openMessage struct {
	active bool
	start  time.Time
	model  string
	usage  usage
}

func newTranslator(model *config.Model) *translator {
	return &translator{model: model, now: time.Now, tools: make(map[string]string)}
}

// recordHead carries the fields of every record the translator reads; the
// fields of other record types stay zero. A record whose shape does not
// decode is ignored rather than failing the turn: the engine's record set
// grows, and a record this adapter does not know is not a protocol error.
type recordHead struct {
	Type                  string          `json:"type"`
	Message               json.RawMessage `json:"message"`
	AssistantMessageEvent json.RawMessage `json:"assistantMessageEvent"`
	Usage                 *usage          `json:"usage"`
	ToolCallID            string          `json:"toolCallId"`
	ToolName              string          `json:"toolName"`
	Result                json.RawMessage `json:"result"`
	IsError               bool            `json:"isError"`
	Success               *bool           `json:"success"`
	FinalError            string          `json:"finalError"`
}

// usage is the engine's token accounting for one model request.
type usage struct {
	Input      int64  `json:"input"`
	Output     int64  `json:"output"`
	CacheRead  int64  `json:"cacheRead"`
	CacheWrite int64  `json:"cacheWrite"`
	Reasoning  *int64 `json:"reasoning"`
}

// apply copies the usage onto a model call. kagent counts cached tokens
// inside InputTokens; the engine reports them apart from input, so they are
// added back while the cache counters keep their own fields.
func (u usage) apply(call *runtime.ModelCall) {
	call.InputTokens = u.Input + u.CacheRead + u.CacheWrite
	call.CacheReadTokens, call.CacheWriteTokens, call.OutputTokens = u.CacheRead, u.CacheWrite, u.Output
	if u.Reasoning != nil {
		call.ReasoningOutputTokens = *u.Reasoning
	}
}

// messageRecord is the message of a message_start or message_end record.
type messageRecord struct {
	Role       string `json:"role"`
	Provider   string `json:"provider"`
	Model      string `json:"model"`
	StopReason string `json:"stopReason"`
	// ErrorMessage is set on a message that stopped with an error, which the
	// engine may leave empty.
	ErrorMessage string `json:"errorMessage"`
	Usage        *usage `json:"usage"`
}

// assistantMessageEvent is the nested event of a message_update record.
type assistantMessageEvent struct {
	Type     string `json:"type"`
	Delta    string `json:"delta"`
	ToolCall *struct {
		ID        string          `json:"id"`
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	} `json:"toolCall"`
}

// record translates one engine record. Only a record the translator cannot
// decode, or a sink that stops accepting, is an error.
func (t *translator) record(raw json.RawMessage, sink runtime.EventSink, logger *slog.Logger) error {
	t.records++
	var head recordHead
	if err := json.Unmarshal(raw, &head); err != nil {
		logger.Debug("torus record does not decode; ignored", "error", err)
		return nil
	}
	switch head.Type {
	case "message_start":
		return t.messageStart(head, sink)
	case "message_update":
		return t.messageUpdate(head, sink)
	case "tool_execution_end":
		return t.toolExecutionEnd(head, sink)
	case "message_end":
		return t.messageEnd(head, sink)
	case "auto_retry_end":
		if head.Success != nil && !*head.Success {
			if head.FinalError == "" {
				t.failed = &runtime.Failure{Message: retryFailure}
			} else {
				t.failed = newFailure("%s", head.FinalError)
			}
		}
	}
	return nil
}

func (t *translator) messageStart(head recordHead, _ runtime.EventSink) error {
	var message messageRecord
	if err := json.Unmarshal(head.Message, &message); err != nil {
		return fmt.Errorf("decode torus message_start: %w", err)
	}
	if message.Role != "assistant" {
		return nil
	}
	t.open = openMessage{active: true, start: t.now(), model: message.Model}
	return nil
}

func (t *translator) messageUpdate(head recordHead, sink runtime.EventSink) error {
	if head.Usage != nil {
		t.open.usage = *head.Usage
	}
	var event assistantMessageEvent
	if err := json.Unmarshal(head.AssistantMessageEvent, &event); err != nil {
		return fmt.Errorf("decode torus message_update: %w", err)
	}
	switch event.Type {
	case "text_delta":
		return sink.TextDelta(runtime.TextDelta{Text: event.Delta})
	case "toolcall_end":
		if event.ToolCall == nil {
			return fmt.Errorf("decode torus toolcall_end: no toolCall")
		}
		arguments, err := decodeArguments(event.ToolCall.Arguments)
		if err != nil {
			return fmt.Errorf("decode torus toolcall_end: %w", err)
		}
		if _, done := t.tools[event.ToolCall.ID]; !done {
			t.order = append(t.order, event.ToolCall.ID)
		}
		t.tools[event.ToolCall.ID] = event.ToolCall.Name
		return sink.ToolCall(runtime.ToolCall{ID: event.ToolCall.ID, Name: event.ToolCall.Name, Arguments: arguments})
	}
	return nil
}

func (t *translator) toolExecutionEnd(head recordHead, sink runtime.EventSink) error {
	var result any
	if len(head.Result) > 0 {
		if err := json.Unmarshal(head.Result, &result); err != nil {
			return fmt.Errorf("decode torus tool_execution_end result: %w", err)
		}
	}
	delete(t.tools, head.ToolCallID)
	// The tool ran and reported, so its status is ToolRan even when the
	// report is an error; ToolUnfinished is reserved for a result that
	// never arrived.
	return sink.ToolResult(runtime.ToolResult{ID: head.ToolCallID, Name: head.ToolName, Result: result, IsError: head.IsError})
}

func (t *translator) messageEnd(head recordHead, sink runtime.EventSink) error {
	var message messageRecord
	if err := json.Unmarshal(head.Message, &message); err != nil {
		return fmt.Errorf("decode torus message_end: %w", err)
	}
	if message.Role != "assistant" {
		return nil
	}
	end := t.now()
	call := runtime.ModelCall{Provider: message.Provider, ResponseModel: message.Model, StopReason: message.StopReason, End: end}
	if call.Provider == "" && t.model != nil {
		call.Provider = t.model.Provider
	}
	if !t.model.IsZero() {
		call.RequestModel = t.model.Ref()
	} else {
		call.RequestModel = t.open.model
	}
	call.Start = end
	if t.open.active {
		call.Start = t.open.start
	}
	if message.Usage != nil {
		message.Usage.apply(&call)
	} else {
		t.open.usage.apply(&call)
	}
	t.open.active = false
	sink.ModelCall(call)
	if message.StopReason != tracing.FinishReasonError {
		t.failed = nil
	} else {
		// A message that stopped with an error and names none keeps the
		// reason already recorded, such as the final error of the retry it
		// ended.
		if message.ErrorMessage != "" || t.failed == nil {
			t.failed = newFailure("%s", message.ErrorMessage)
		}
	}
	return nil
}

// decodeArguments reads a tool call's arguments as the map kagent publishes.
// The engine sends a JSON object; a provider that serialized the arguments
// to a string is decoded, and anything else is kept under one key rather
// than dropped.
func decodeArguments(raw json.RawMessage) (map[string]any, error) {
	if len(raw) == 0 {
		return map[string]any{}, nil
	}
	var arguments map[string]any
	if err := json.Unmarshal(raw, &arguments); err == nil {
		if arguments == nil {
			arguments = map[string]any{}
		}
		return arguments, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		var decoded map[string]any
		if json.Unmarshal([]byte(text), &decoded) == nil && decoded != nil {
			return decoded, nil
		}
		return map[string]any{"value": text}, nil
	}
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return map[string]any{"value": value}, nil
}

// endReason is how a turn ended, for the calls it left open.
type endReason int

const (
	// endSettled is a settle the engine reached on its own.
	endSettled endReason = iota
	// endAborted is a settle after an abort.
	endAborted
	// endCanceled is a cancellation this adapter started.
	endCanceled
	// endCrashed is the engine leaving before the settle.
	endCrashed
)

// finish emits what the turn left open: the assistant message still being
// streamed becomes a partial model call, and every tool call without a
// result gets an unfinished placeholder. It is called once per turn, after
// the last record, so the sink never sees a result after a placeholder.
func (t *translator) finish(sink runtime.EventSink, reason endReason) error {
	if t.open.active {
		call := runtime.ModelCall{
			ResponseModel: t.open.model, RequestModel: t.open.model,
			Start: t.open.start, End: t.now(), UsagePartial: true,
			Canceled: reason == endAborted || reason == endCanceled,
		}
		if t.model != nil {
			call.Provider = t.model.Provider
		}
		if !t.model.IsZero() {
			call.RequestModel = t.model.Ref()
		}
		if reason == endCrashed {
			call.StopReason = tracing.FinishReasonError
		}
		t.open.usage.apply(&call)
		t.open.active = false
		sink.ModelCall(call)
	}
	for _, id := range t.order {
		name, open := t.tools[id]
		if !open {
			continue
		}
		delete(t.tools, id)
		if err := sink.ToolResult(runtime.ToolResult{ID: id, Name: name, Result: unfinishedToolResult, IsError: true, Status: runtime.ToolUnfinished}); err != nil {
			return err
		}
	}
	t.order = nil
	return nil
}

// failure is the turn's failure, nil when the turn did not fail.
func (t *translator) failure() *runtime.Failure {
	return t.failed
}

// abandoned reports whether the child left before writing any record, which
// with a resumed session is the engine refusing the session id.
func (t *translator) abandoned() bool {
	return t.records == 0
}
