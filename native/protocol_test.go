package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"testing"
)

func encodeFrame(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out bytes.Buffer
	if err := binary.Write(&out, binary.LittleEndian, uint32(len(b))); err != nil {
		t.Fatalf("write len: %v", err)
	}
	out.Write(b)
	return out.Bytes()
}

func TestProtocolPipelinedReads(t *testing.T) {
	// Put 3 messages back-to-back in a single buffer (regression test for old TS chunk-drop bug).
	var stream bytes.Buffer
	stream.Write(encodeFrame(t, map[string]any{"type": "hello"}))
	stream.Write(encodeFrame(t, map[string]any{"type": "download", "id": "1", "url": "https://example.com/a"}))
	stream.Write(encodeFrame(t, map[string]any{"type": "cancel", "id": "1"}))

	p := NewProtocol(&stream, io.Discard)

	m1, err := p.ReadMessage()
	if err != nil || m1.Type != "hello" {
		t.Fatalf("msg 1: got (%+v, %v)", m1, err)
	}
	m2, err := p.ReadMessage()
	if err != nil || m2.Type != "download" || m2.ID != "1" || m2.URL != "https://example.com/a" {
		t.Fatalf("msg 2: got (%+v, %v)", m2, err)
	}
	m3, err := p.ReadMessage()
	if err != nil || m3.Type != "cancel" || m3.ID != "1" {
		t.Fatalf("msg 3: got (%+v, %v)", m3, err)
	}
	if _, err := p.ReadMessage(); err != io.EOF {
		t.Fatalf("expected EOF, got %v", err)
	}
}

func TestProtocolRejectsOversizedIncoming(t *testing.T) {
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, uint32(maxIncomingMessageBytes+1))
	p := NewProtocol(&buf, io.Discard)
	if _, err := p.ReadMessage(); err == nil {
		t.Fatal("expected error for oversized message")
	}
}

func TestProtocolConcurrentSends(t *testing.T) {
	var out bytes.Buffer
	p := NewProtocol(bytes.NewReader(nil), &out)

	const workers = 20
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(n int) {
			defer wg.Done()
			if err := p.Send(map[string]any{"type": "download_progress", "percent": n}); err != nil {
				t.Errorf("send %d: %v", n, err)
			}
		}(i)
	}
	wg.Wait()

	// Verify every single frame in out is valid length-prefixed JSON.
	r := bytes.NewReader(out.Bytes())
	count := 0
	for {
		var length uint32
		err := binary.Read(r, binary.LittleEndian, &length)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read header %d: %v", count, err)
		}
		body := make([]byte, length)
		if _, err := io.ReadFull(r, body); err != nil {
			t.Fatalf("read body %d: %v", count, err)
		}
		var m map[string]any
		if err := json.Unmarshal(body, &m); err != nil {
			t.Fatalf("invalid json frame %d: %v", count, err)
		}
		count++
	}
	if count != workers {
		t.Fatalf("expected %d frames, got %d", workers, count)
	}
}

func TestOversizedMessageIsSkipped(t *testing.T) {
	var in bytes.Buffer
	big := make([]byte, maxIncomingMessageBytes+1)
	_ = binary.Write(&in, binary.LittleEndian, uint32(len(big)))
	in.Write(big)
	next := []byte(`{"type":"hello"}`)
	_ = binary.Write(&in, binary.LittleEndian, uint32(len(next)))
	in.Write(next)

	p := NewProtocol(&in, io.Discard)
	if _, err := p.ReadMessage(); !errors.Is(err, errMessageTooLarge) {
		t.Fatalf("got %v, want errMessageTooLarge", err)
	}
	msg, err := p.ReadMessage()
	if err != nil || msg.Type != "hello" {
		t.Fatalf("next message: %v, %v", msg, err)
	}
}
