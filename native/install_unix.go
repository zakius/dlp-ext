//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func ensureExecutable(path string) error {
	return os.Chmod(path, 0o755)
}

func replaceBinaryFile(newPath, targetPath string) error {
	return os.Rename(newPath, targetPath)
}

func registerPlatformHost(_, _ string) error {
	return nil
}

func unregisterPlatformHost() error {
	return nil
}

// detectPlatformDownloadDir reads XDG_DOWNLOAD_DIR from env or ~/.config/user-dirs.dirs on Linux
// so localized folders like ~/Pobrane are respected automatically.
func detectPlatformDownloadDir() string {
	if runtime.GOOS != "linux" {
		return filepath.Join(getHomeDir(), "Downloads")
	}
	if envDir := strings.TrimSpace(os.Getenv("XDG_DOWNLOAD_DIR")); envDir != "" {
		return expandTilde(envDir)
	}

	cfgHome := os.Getenv("XDG_CONFIG_HOME")
	if cfgHome == "" {
		cfgHome = filepath.Join(getHomeDir(), ".config")
	}
	data, err := os.ReadFile(filepath.Join(cfgHome, "user-dirs.dirs"))
	if err == nil {
		if dir := parseXDGDownloadDir(string(data), getHomeDir()); dir != "" {
			return dir
		}
	}
	return filepath.Join(getHomeDir(), "Downloads")
}

func parseXDGDownloadDir(content, home string) string {
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "#") || !strings.HasPrefix(line, "XDG_DOWNLOAD_DIR=") {
			continue
		}
		val := strings.TrimSpace(strings.TrimPrefix(line, "XDG_DOWNLOAD_DIR="))
		val = strings.Trim(val, `"'`)
		val = strings.ReplaceAll(val, "$HOME", home)
		val = strings.ReplaceAll(val, "${HOME}", home)
		if val != "" {
			return filepath.Clean(val)
		}
	}
	return ""
}
