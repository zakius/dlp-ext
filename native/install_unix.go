//go:build !windows

package main

import "os"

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
