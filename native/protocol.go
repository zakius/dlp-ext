package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

const (
	// Firefox caps outgoing native messaging payloads at 1 MiB.
	maxIncomingMessageBytes = 16 << 20 // 16 MiB
	maxOutgoingMessageBytes = 950 << 10
)

// IncomingMessage represents any message sent from the Firefox extension.
type IncomingMessage struct {
	Type        string            `json:"type"`
	ID          string            `json:"id,omitempty"`
	URL         string            `json:"url,omitempty"`
	Preset      string            `json:"preset,omitempty"`
	YtdlpPath   string            `json:"ytdlpPath,omitempty"`
	DownloadDir string            `json:"downloadDir,omitempty"`
	YtdlpArgs   string            `json:"ytdlpArgs,omitempty"`
	Cookies     string            `json:"cookies,omitempty"`
	PageHTML    string            `json:"pageHtml,omitempty"` // the browser's copy of URL; see page_plugin.py
	PageURL     string            `json:"pageUrl,omitempty"`  // where that copy ended up after redirects
	AudioURL    string            `json:"audioUrl,omitempty"` // the sound, when URL is a file with only a picture
	Headers     map[string]string `json:"headers,omitempty"`  // sent with every request yt-dlp makes
	Title       string            `json:"title,omitempty"`    // title for a bare media URL
	Playlist    bool              `json:"playlist,omitempty"`
	Message     string            `json:"message,omitempty"` // a line for the log
	Path        string            `json:"path,omitempty"`
	Runtime     string            `json:"runtime,omitempty"`
	Force       bool              `json:"force,omitempty"`
}

var errMessageTooLarge = errors.New("incoming message too large")

// Protocol handles 4-byte little-endian length-prefixed JSON framing over stdio.
type Protocol struct {
	in      io.Reader
	out     io.Writer
	writeMu sync.Mutex
}

func NewProtocol(in io.Reader, out io.Writer) *Protocol {
	return &Protocol{in: in, out: out}
}

// ReadMessage reads a single length-prefixed JSON message from stdin.
// Because it uses io.ReadFull on exact byte counts, pipelined messages in the
// same buffer are never dropped or desynchronized.
func (p *Protocol) ReadMessage() (*IncomingMessage, error) {
	var length uint32
	if err := binary.Read(p.in, binary.LittleEndian, &length); err != nil {
		return nil, err
	}
	if length == 0 {
		return nil, errors.New("received empty native message")
	}
	if length > maxIncomingMessageBytes {
		// Skip it, so the next message still lines up and running downloads go on.
		if _, err := io.CopyN(io.Discard, p.in, int64(length)); err != nil {
			return nil, fmt.Errorf("incomplete message body: %w", err)
		}
		return nil, fmt.Errorf("%w: %d bytes", errMessageTooLarge, length)
	}

	buf := make([]byte, length)
	if _, err := io.ReadFull(p.in, buf); err != nil {
		return nil, fmt.Errorf("incomplete message body: %w", err)
	}

	var msg IncomingMessage
	if err := json.Unmarshal(buf, &msg); err != nil {
		return nil, fmt.Errorf("invalid JSON message: %w", err)
	}
	return &msg, nil
}

// Send serializes v as JSON and writes it with a 4-byte little-endian length prefix.
// Safe for concurrent calls from multiple download goroutines.
func (p *Protocol) Send(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if len(payload) > maxOutgoingMessageBytes {
		return fmt.Errorf("outgoing message exceeds Firefox 1 MiB limit (%d bytes)", len(payload))
	}

	p.writeMu.Lock()
	defer p.writeMu.Unlock()

	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := p.out.Write(header[:]); err != nil {
		return err
	}
	_, err = p.out.Write(payload)
	return err
}
