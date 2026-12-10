package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const maxLogBytes = 1 << 20 // 1 MiB

var (
	logMu sync.Mutex
)

func getHomeDir() string {
	if h, err := os.UserHomeDir(); err == nil && h != "" {
		return h
	}
	if h := os.Getenv("HOME"); h != "" {
		return h
	}
	if h := os.Getenv("USERPROFILE"); h != "" {
		return h
	}
	return "."
}

func getLogFilePath() string {
	return filepath.Join(getHomeDir(), "ytdlp_connector.log")
}

// LogLine appends a timestamped line to the connector log file, rotating at 1 MiB.
func LogLine(level, format string, args ...any) {
	logMu.Lock()
	defer logMu.Unlock()

	path := getLogFilePath()
	if info, err := os.Stat(path); err == nil && info.Size() >= maxLogBytes {
		_ = os.Rename(path, path+".old")
	}

	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return
	}
	defer f.Close()

	msg := fmt.Sprintf(format, args...)
	line := fmt.Sprintf("[%s] [%s] %s\n", time.Now().UTC().Format(time.RFC3339), level, msg)
	_, _ = f.WriteString(line)
}

func LogInfo(format string, args ...any)  { LogLine("INFO", format, args...) }
func LogWarn(format string, args ...any)  { LogLine("WARN", format, args...) }
func LogError(format string, args ...any) { LogLine("ERROR", format, args...) }

// ReadLogTail returns the last maxLines lines from the connector log file.
func ReadLogTail(maxLines int) string {
	logMu.Lock()
	defer logMu.Unlock()

	data, err := os.ReadFile(getLogFilePath())
	if err != nil {
		return "(no log file yet)"
	}
	lines := strings.Split(strings.TrimRight(string(data), "\r\n"), "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}
