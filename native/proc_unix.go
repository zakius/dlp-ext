//go:build !windows

package main

import (
	"os/exec"
	"syscall"
	"time"
)

func configureChildCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setpgid: true,
	}
}

func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	// Give yt-dlp a brief chance to clean up .part files on SIGTERM before SIGKILL.
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	go func() {
		time.Sleep(800 * time.Millisecond)
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = cmd.Process.Kill()
	}()
}

func decodeOSBytes(b []byte) string {
	return string(b)
}
